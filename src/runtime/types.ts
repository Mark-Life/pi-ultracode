/**
 * Shared types for the Pi dynamic-ultracodes runtime.
 *
 * Shapes intentionally mirror the Claude Code workflow record format
 * (see research doc) so runs are familiar and tooling can be ported.
 */

import type { BackendName } from "./backends/types.ts";
import type { PipelineStage } from "./parallel.ts";

/** Plain JSON Schema object embedded in an ultracode script. */
export type JsonSchema = Record<string, unknown>;

/** Reasoning effort, mapped to Pi's `--thinking` levels. */
export type Effort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

/** Options accepted by the injected `agent()` global. */
export type AgentOptions = {
  /** Display/progress label, e.g. `review:token-math`. */
  label?: string;
  /** Phase name for progress grouping. Defaults to the current phase. */
  phase?: string;
  /** JSON Schema; when present the child must return matching JSON. */
  schema?: JsonSchema;
  /** Model pattern/id passed to `pi --model`. Defaults to Pi's default. */
  model?: string;
  /** Reasoning effort, mapped to `pi --thinking`. */
  effort?: Effort;
  /**
   * Tool selection (forgiving, since scripts are untyped JS):
   * `undefined`/`true` = child's default toolset; `false`/`[]` = `--no-tools`;
   * a comma string (`"read,grep"`) or `string[]` = exactly those tools.
   */
  tools?: string[] | string | boolean;
  /** Extra system prompt text appended for this child. */
  system?: string;
  /** Named agent (looked up in agents dirs) used as the system prompt. */
  agentType?: string;
  /** Working directory for the child. Defaults to the ultracode cwd. */
  cwd?: string;
};

/** Token/cost accounting aggregated from a child agent run. */
export type AgentUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /**
   * Tokens billed across the whole run: the provider's per-turn total summed
   * the same way cost is. Cache reads count, so this exceeds the final context
   * size on a cached conversation.
   */
  totalTokens: number;
  cost: number;
  turns: number;
};

export const emptyUsage = (): AgentUsage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: 0,
  turns: 0,
});

/** Metadata block every ultracode script declares. */
export type UltracodeMeta = {
  name: string;
  description: string;
  phases?: Array<{ title: string; detail?: string }>;
};

/** A phase boundary in the progress timeline. */
export type PhaseProgress = {
  type: "ultracode_phase";
  index: number;
  title: string;
};

/** A single child-agent entry in the progress timeline. */
export type AgentProgress = {
  type: "ultracode_agent";
  index: number;
  label: string;
  phaseIndex: number;
  phaseTitle: string;
  model?: string;
  state: "queued" | "running" | "done" | "failed";
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  attempt: number;
  tokens?: number;
  cost?: number;
  toolCalls?: number;
  lastToolName?: string;
  promptPreview?: string;
  resultPreview?: string;
  error?: string;
  /** Served from a prior run's journal: nothing was spawned and nothing billed. */
  replayed?: boolean;
};

export type ProgressEntry = PhaseProgress | AgentProgress;

/** Persisted record of one ultracode run. */
export type UltracodeRunRecord = {
  runId: string;
  ultracodeName: string;
  summary?: string;
  status: "running" | "completed" | "failed" | "aborted";
  scriptPath: string;
  startTime: number;
  durationMs?: number;
  phases?: UltracodeMeta["phases"];
  agentCount: number;
  totalTokens: number;
  totalCost: number;
  totalToolCalls: number;
  logs: string[];
  progress: ProgressEntry[];
  result?: unknown;
  error?: string;
  /** Run id this run resumed from, when it replayed an earlier journal. */
  resumedFrom?: string;
  /** How many agents were served from that journal instead of spawned. */
  replayedAgents?: number;
  /** Script args this run was started with, so a resume can reuse them. */
  args?: unknown;
  /** Transport its children ran through: `spawn` subprocesses or in-process `sdk` sessions. */
  backend?: BackendName;
};

/** The globals injected into an ultracode script's scope. */
export type UltracodeRuntimeApi = {
  agent: (prompt: string, options?: AgentOptions) => Promise<unknown>;
  parallel: <T>(
    tasks: Array<() => Promise<T>>,
    opts?: { failFast?: boolean },
  ) => Promise<Array<T | null>>;
  /**
   * Every item through every stage, no barrier between stages. A stage sees
   * `(prevResult, originalItem, index)`; throwing or returning null/undefined
   * drops that item to `null` and skips its remaining stages.
   */
  pipeline: <T>(items: readonly T[], ...stages: Array<PipelineStage<T>>) => Promise<unknown[]>;
  phase: (title: string) => void;
  log: (message: string) => void;
  args: unknown;
};
