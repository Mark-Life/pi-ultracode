/**
 * UltracodeRun — owns the state of one ultracode execution: phases, logs, the
 * progress timeline, usage totals, persistence, and the injected runtime API
 * (agent / parallel / phase / log).
 */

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

const fmtTokens = (n: number): string => {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
};

const preview = (s: string, n: number): string => {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > n ? `${clean.slice(0, n)}…` : clean;
};

export type UltracodeRunOptions = {
  runId: string;
  scriptPath: string;
  cwd: string;
  signal?: AbortSignal;
  /** Sink for human-readable progress lines. */
  emit: (line: string) => void;
  concurrency?: number;
};

export class UltracodeRun {
  readonly record: UltracodeRunRecord;
  private readonly cwd: string;
  private readonly signal?: AbortSignal;
  private readonly emit: (line: string) => void;
  private readonly concurrency: number;
  private phaseIndex = -1;
  private agentSeq = 0;

  constructor(opts: UltracodeRunOptions) {
    this.cwd = opts.cwd;
    this.signal = opts.signal;
    this.emit = opts.emit;
    this.concurrency = opts.concurrency ?? defaultConcurrency();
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

  private phase = (title: string): void => {
    this.phaseIndex++;
    this.record.progress.push({ type: "ultracode_phase", index: this.phaseIndex, title });
    this.emit(`\n▸ ${title}`);
  };

  private log = (message: string): void => {
    this.record.logs.push(message);
    this.emit(`• ${message}`);
  };

  private agent = async (prompt: string, options: AgentOptions = {}): Promise<unknown> => {
    const index = this.agentSeq++;
    const phaseTitle =
      options.phase ?? (this.phaseIndex >= 0 ? this.currentPhaseTitle() : "");
    const label = options.label ?? `agent-${index}`;
    const entry: AgentProgress = {
      type: "ultracode_agent",
      index,
      label,
      phaseIndex: this.phaseIndex,
      phaseTitle,
      state: "queued",
      queuedAt: Date.now(),
      attempt: 1,
      promptPreview: preview(prompt, 140),
    };
    this.record.progress.push(entry);
    this.record.agentCount++;

    const onProgress = (patch: AgentProgressPatch): void => {
      if (patch.state === "running" && !entry.startedAt) entry.startedAt = Date.now();
      if (patch.state) entry.state = patch.state;
      if (patch.model) entry.model = patch.model;
      if (patch.tokens !== undefined) entry.tokens = patch.tokens;
      if (patch.cost !== undefined) entry.cost = patch.cost;
      if (patch.toolCalls !== undefined) entry.toolCalls = patch.toolCalls;
      if (patch.lastToolName) entry.lastToolName = patch.lastToolName;
    };

    try {
      const result = await runAgent(prompt, options, options.cwd ?? this.cwd, this.signal, onProgress);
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
      entry.endedAt = Date.now();
      entry.durationMs = entry.endedAt - (entry.startedAt ?? entry.queuedAt);
      entry.state = "failed";
      entry.error = (error as Error).message;
      this.emit(`  ✗ ${label}  ${preview((error as Error).message, 120)}`);
      throw error;
    }
  };

  private currentPhaseTitle(): string {
    for (let i = this.record.progress.length - 1; i >= 0; i--) {
      const e = this.record.progress[i]!;
      if (e.type === "ultracode_phase") return e.title;
    }
    return "";
  }

  private parallel = async <T>(
    tasks: Array<() => Promise<T>>,
    opts?: { failFast?: boolean },
  ): Promise<Array<T | null>> =>
    runBounded(tasks, this.concurrency, undefined, opts?.failFast ?? false);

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
  }

  finalize(status: UltracodeRunRecord["status"], result?: unknown, error?: string): void {
    this.record.status = status;
    this.record.durationMs = Date.now() - this.record.startTime;
    if (result !== undefined) this.record.result = result;
    if (error) this.record.error = error;
    try {
      const dir = this.runDir();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify(this.record, null, 2), "utf8");
    } catch {
      /* best-effort */
    }
  }
}
