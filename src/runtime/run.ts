/**
 * UltracodeRun — owns the state of one ultracode execution: phases, logs, the
 * progress timeline, usage totals, persistence, and the injected runtime API
 * (agent / parallel / phase / log).
 *
 * Every agent() call is journaled to `journal.jsonl` before its promise
 * resolves. When a `replay` store is supplied, a call whose content key is
 * already in that journal returns the recorded result: no permit, no child, no
 * billing — and the same line is journaled forward into this run.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import { type AgentProgressPatch, runAgent } from "./agent.ts";
import {
  agentKey,
  type JournalWriter,
  openJournal,
  type ReplayStore,
  safeStringify,
} from "./journal.ts";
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

/** Text form of a replayed value, for the progress preview. */
const asText = (value: unknown): string =>
  typeof value === "string" ? value : safeStringify(value, 0);

export interface UltracodeRunOptions {
  runId: string;
  scriptPath: string;
  cwd: string;
  signal?: AbortSignal;
  /** Sink for human-readable progress lines. */
  emit: (line: string) => void;
  concurrency?: number;
  /** Prior run's journal; hits skip the spawn entirely. */
  replay?: ReplayStore;
  /** Run id the journal came from, recorded for the summary. */
  resumedFrom?: string;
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
  private replayedCount = 0;
  private writeTimer?: ReturnType<typeof setTimeout>;
  private readonly replay?: ReplayStore;
  private readonly journal: JournalWriter;

  constructor(opts: UltracodeRunOptions) {
    this.cwd = opts.cwd;
    this.signal = opts.signal;
    this.emit = opts.emit;
    this.semaphore = createSemaphore(opts.concurrency ?? defaultConcurrency());
    this.replay = opts.replay;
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
    if (opts.resumedFrom) this.record.resumedFrom = opts.resumedFrom;
    this.journal = openJournal(path.join(this.runDir(), "journal.jsonl"), (message) =>
      this.emit(`  ⚠ journal write failed: ${message} (resume will not see this run)`),
    );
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

    const key = agentKey(prompt, options);
    const hit = this.replay?.take(key);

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

    if (hit) {
      // Nothing is spawned and no permit is taken: the result already exists.
      entry.state = hit.ok ? "done" : "failed";
      entry.replayed = true;
      entry.attempt = hit.attempts;
      entry.endedAt = entry.queuedAt;
      entry.durationMs = 0;
      if (hit.ok) entry.resultPreview = preview(asText(hit.value), 160);
      else entry.error = hit.error ?? "replayed failure";
      this.replayedCount++;
      this.record.replayedAgents = this.replayedCount;
      // Journaled forward, so resuming this run replays the same prefix again.
      this.journal.appendResult({
        key,
        agentIndex: index,
        label,
        ok: hit.ok,
        value: hit.ok ? hit.value : null,
        error: hit.error,
        attempts: hit.attempts,
        tokens: hit.tokens,
        cost: hit.cost,
        toolCalls: hit.toolCalls,
        durationMs: hit.durationMs,
      });
      this.emit(`  ⟲ ${label}  replayed${hit.ok ? "" : " (failed then)"}`);
      this.scheduleRecordWrite();
      return hit.ok ? hit.value : null;
    }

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
      this.journal.appendStarted({ key, agentIndex: index, label });
      const result = await runAgent(prompt, options, options.cwd ?? this.cwd, child.signal, onProgress);
      entry.endedAt = Date.now();
      entry.durationMs = entry.endedAt - (entry.startedAt ?? entry.queuedAt);
      entry.state = "done";
      entry.resultPreview = preview(result.text, 160);
      this.record.totalTokens += result.usage.totalTokens;
      this.record.totalCost += result.usage.cost;
      this.record.totalToolCalls += result.toolCalls;
      this.journal.appendResult({
        key,
        agentIndex: index,
        label,
        ok: true,
        value: result.value,
        attempts: result.attempts,
        tokens: result.usage.totalTokens,
        cost: result.usage.cost,
        toolCalls: result.toolCalls,
        durationMs: entry.durationMs,
      });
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
      // A cancelled call is not a result. Journaling it would make the resume
      // of a killed run replay `null` here instead of doing the work.
      if (!child.signal.aborted) {
        this.journal.appendResult({
          key,
          agentIndex: index,
          label,
          ok: false,
          value: null,
          error: entry.error,
          attempts: entry.attempt,
          tokens: entry.tokens,
          cost: entry.cost,
          toolCalls: entry.toolCalls,
          durationMs: entry.durationMs,
        });
      }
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
    // Recorded so a resume of this run can reuse the same args.
    if (args !== undefined) this.record.args = args;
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

  /** Agents seen so far, by outcome. Replayed hits also count under their state. */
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
    return {
      done,
      failed,
      unfinished,
      replayed: this.replayedCount,
      total: done + failed + unfinished,
    };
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
