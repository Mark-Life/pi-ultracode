/**
 * UltracodeRun — owns the state of one ultracode execution: phases, logs, the
 * progress timeline, usage totals, persistence, and the injected runtime API
 * (agent / parallel / phase / log).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import { type AgentProgressPatch, runAgent } from "./agent.ts";
import { defaultConcurrency, runBounded } from "./parallel.ts";
import {
  type AgentOptions,
  type AgentProgress,
  type UltracodeMeta,
  type UltracodeRunRecord,
  type UltracodeRuntimeApi,
} from "./types.ts";

/** Longest gap between `run.json` writes while agents are settling. */
const RECORD_WRITE_DEBOUNCE_MS = 1000;

/** Phase agents land in when the script spawns one before calling `phase()`. */
const IMPLICIT_PHASE_TITLE = "Agents";

const fmtTokens = (n: number): string => {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
};

const preview = (s: string, n: number): string => {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > n ? `${clean.slice(0, n)}…` : clean;
};

/**
 * A `parallel()` batch: the children started under it, plus a cancel signal so
 * a failFast rejection can kill them and stop later calls from starting.
 */
interface BatchScope {
  readonly cancel: AbortController;
  readonly children: Set<AbortController>;
}

/** Enclosing batches, outermost first, for the currently executing task. */
const batchScopes = new AsyncLocalStorage<BatchScope[]>();

/** FIFO permit pool; `acquire` resolves with an idempotent release. */
const createSemaphore = (limit: number) => {
  const waiting: Array<() => void> = [];
  let active = 0;
  const handOff = (): void => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };
  const acquire = async () => {
    if (active < limit) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      handOff();
    };
  };
  return { acquire };
};

/** Last-resort serializer: survives cycles, `Map`/`Set` and `BigInt`. */
const safeStringify = (value: unknown): string => {
  const seen = new WeakSet<object>();
  return JSON.stringify(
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
    2,
  );
};

export interface UltracodeRunOptions {
  runId: string;
  scriptPath: string;
  cwd: string;
  signal?: AbortSignal;
  /** Sink for human-readable progress lines. */
  emit: (line: string) => void;
  concurrency?: number;
}

export class UltracodeRun {
  readonly record: UltracodeRunRecord;
  private readonly cwd: string;
  private readonly signal?: AbortSignal;
  private readonly emit: (line: string) => void;
  private readonly semaphore: ReturnType<typeof createSemaphore>;
  /** Index of the phase `phase()` last opened; agents default to it. */
  private phaseIndex = -1;
  /** Next phase index to hand out. */
  private phaseCount = 0;
  private agentSeq = 0;
  private writeTimer?: ReturnType<typeof setTimeout>;

  constructor(opts: UltracodeRunOptions) {
    this.cwd = opts.cwd;
    this.signal = opts.signal;
    this.emit = opts.emit;
    this.semaphore = createSemaphore(opts.concurrency ?? defaultConcurrency());
    this.record = {
      runId: opts.runId,
      ultracodeName: opts.runId,
      status: "running",
      scriptPath: opts.scriptPath,
      startTime: Date.now(),
      agentCount: 0,
      totalTokens: 0,
      totalCost: 0,
      totalToolCalls: 0,
      logs: [],
      progress: [],
    };
  }

  setMeta(meta: UltracodeMeta): void {
    this.record.ultracodeName = meta.name;
    this.record.summary = meta.description;
    this.record.phases = meta.phases;
  }

  private addPhase = (title: string): number => {
    const index = this.phaseCount++;
    this.record.progress.push({ type: "ultracode_phase", index, title });
    this.emit(`\n▸ ${title}`);
    return index;
  };

  private phase = (title: string): void => {
    this.phaseIndex = this.addPhase(title);
  };

  /** Title → index, opening the phase if that title has not been seen yet. */
  private resolvePhase = (title: string): number => {
    for (const entry of this.record.progress) {
      if (entry.type === "ultracode_phase" && entry.title === title) return entry.index;
    }
    return this.addPhase(title);
  };

  /** Phase agents attach to by default, opening an implicit one if needed so no
   * agent ends up outside every pane. */
  private currentPhase = (): number => {
    if (this.phaseIndex < 0) this.phaseIndex = this.addPhase(IMPLICIT_PHASE_TITLE);
    return this.phaseIndex;
  };

  private phaseTitleAt = (index: number): string => {
    if (index < 0) return "";
    for (const entry of this.record.progress) {
      if (entry.type === "ultracode_phase" && entry.index === index) return entry.title;
    }
    return "";
  };

  private log = (message: string): void => {
    this.record.logs.push(message);
    this.emit(`• ${message}`);
  };

  private agent = async (prompt: string, options: AgentOptions = {}): Promise<unknown> => {
    const scopes = batchScopes.getStore() ?? [];
    // A failFast sibling already sank this batch: start nothing new.
    if (scopes.some((scope) => scope.cancel.signal.aborted)) return null;

    const index = this.agentSeq++;
    const phaseIndex = options.phase ? this.resolvePhase(options.phase) : this.currentPhase();
    const label = options.label ?? `agent-${index}`;
    const entry: AgentProgress = {
      type: "ultracode_agent",
      index,
      label,
      phaseIndex,
      phaseTitle: this.phaseTitleAt(phaseIndex),
      state: "queued",
      queuedAt: Date.now(),
      attempt: 1,
      promptPreview: preview(prompt, 140),
    };
    this.record.progress.push(entry);
    this.record.agentCount++;

    let spawns = 0;
    const onProgress = (patch: AgentProgressPatch): void => {
      if (patch.state === "running") {
        spawns++;
        if (!entry.startedAt) entry.startedAt = Date.now();
      }
      // Each spawn is one attempt, so a schema retry shows up as attempt 2.
      entry.attempt = patch.attempt ?? Math.max(entry.attempt, spawns);
      if (patch.state) entry.state = patch.state;
      if (patch.model) entry.model = patch.model;
      if (patch.tokens !== undefined) entry.tokens = patch.tokens;
      if (patch.cost !== undefined) entry.cost = patch.cost;
      if (patch.toolCalls !== undefined) entry.toolCalls = patch.toolCalls;
      if (patch.lastToolName) entry.lastToolName = patch.lastToolName;
    };

    // Registered before the permit wait, so a cancel that lands while this agent
    // is still queued reaches it and no child is spawned once the permit frees.
    const child = new AbortController();
    const cancelChild = () => child.abort();
    if (this.signal?.aborted) child.abort();
    else this.signal?.addEventListener("abort", cancelChild, { once: true });
    for (const scope of scopes) scope.children.add(child);

    let release: (() => void) | undefined;
    try {
      release = await this.semaphore.acquire();
      if (child.signal.aborted) throw new Error("canceled before start");
      const result = await runAgent(prompt, options, options.cwd ?? this.cwd, child.signal, onProgress);
      entry.endedAt = Date.now();
      entry.durationMs = entry.endedAt - (entry.startedAt ?? entry.queuedAt);
      entry.state = "done";
      entry.resultPreview = preview(result.text, 160);
      this.record.totalTokens += result.usage.totalTokens;
      this.record.totalCost += result.usage.cost;
      this.record.totalToolCalls += result.toolCalls;
      this.emit(
        `  ✓ ${label}  ${fmtTokens(result.usage.totalTokens)} tok  $${result.usage.cost.toFixed(4)}` +
          `  ${result.toolCalls} tools  ${Math.round((entry.durationMs ?? 0) / 1000)}s`,
      );
      return result.value;
    } catch (error) {
      // Terminal failure resolves null so one dead child cannot kill the run;
      // the failure stays visible in the record and in buildSummary's counts.
      entry.endedAt = Date.now();
      entry.durationMs = entry.endedAt - (entry.startedAt ?? entry.queuedAt);
      entry.state = "failed";
      entry.error = (error as Error).message;
      this.emit(`  ✗ ${label}  ${preview((error as Error).message, 120)}`);
      return null;
    } finally {
      release?.();
      this.signal?.removeEventListener("abort", cancelChild);
      for (const scope of scopes) scope.children.delete(child);
      this.scheduleRecordWrite();
    }
  };

  private parallel = async <T>(
    tasks: Array<() => Promise<T>>,
    opts?: { failFast?: boolean },
  ): Promise<Array<T | null>> => {
    const scope: BatchScope = { cancel: new AbortController(), children: new Set() };
    const scopes = [...(batchScopes.getStore() ?? []), scope];
    return batchScopes.run(scopes, () =>
      runBounded(tasks, {
        failFast: opts?.failFast ?? false,
        onFailFast: () => {
          scope.cancel.abort();
          for (const child of scope.children) child.abort();
        },
      }),
    );
  };

  /** Build the globals injected into the ultracode script. */
  buildApi(args: unknown): UltracodeRuntimeApi {
    return { agent: this.agent, parallel: this.parallel, phase: this.phase, log: this.log, args };
  }

  /** Directory holding this run's artifacts. */
  runDir(): string {
    return path.join(this.cwd, ".pi", "ultracode", "runs", this.record.runId);
  }

  /** Copy the script into the run dir at start (for reproducibility). */
  saveScript(scriptSource: string): void {
    try {
      const dir = this.runDir();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "script.js"), scriptSource, "utf8");
    } catch {
      /* persistence is best-effort */
    }
    this.writeRecord();
  }

  private serializeRecord = (): string => {
    try {
      return JSON.stringify(this.record, null, 2);
    } catch (error) {
      const serializationError = (error as Error).message;
      try {
        return safeStringify({ ...this.record, serializationError });
      } catch {
        return JSON.stringify(
          {
            runId: this.record.runId,
            ultracodeName: this.record.ultracodeName,
            status: this.record.status,
            scriptPath: this.record.scriptPath,
            startTime: this.record.startTime,
            agentCount: this.record.agentCount,
            serializationError,
          },
          null,
          2,
        );
      }
    }
  };

  private writeRecord = (): void => {
    try {
      const dir = this.runDir();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "run.json"), this.serializeRecord(), "utf8");
    } catch {
      /* persistence is best-effort */
    }
  };

  /** Coalesce the per-settle writes so a big fan-out does not thrash the disk. */
  private scheduleRecordWrite = (): void => {
    if (this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined;
      this.writeRecord();
    }, RECORD_WRITE_DEBOUNCE_MS);
    this.writeTimer.unref?.();
  };

  /** Agents seen so far, by outcome. */
  agentOutcomes() {
    let done = 0;
    let failed = 0;
    let unfinished = 0;
    for (const entry of this.record.progress) {
      if (entry.type !== "ultracode_agent") continue;
      if (entry.state === "done") done++;
      else if (entry.state === "failed") failed++;
      else unfinished++;
    }
    return { done, failed, unfinished, total: done + failed + unfinished };
  }

  finalize(status: UltracodeRunRecord["status"], result?: unknown, error?: string): void {
    const outcomes = this.agentOutcomes();
    const allFailed = outcomes.total > 0 && outcomes.done === 0;
    this.record.status = status === "completed" && allFailed ? "failed" : status;
    this.record.durationMs = Date.now() - this.record.startTime;
    if (result !== undefined) this.record.result = result;
    if (error) this.record.error = error;
    else if (this.record.status !== status) {
      this.record.error = `all ${outcomes.total} agents failed`;
    }
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = undefined;
    }
    this.writeRecord();
  }
}
