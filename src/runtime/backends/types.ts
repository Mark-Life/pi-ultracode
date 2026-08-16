/**
 * Transport seam for child agents.
 *
 * A backend answers one question: run this child once and give me its
 * transcript plus usage. Everything else — schema instructions, JSON
 * extraction, validation, the corrective retry, named-agent loading, usage
 * aggregation across attempts — stays in `agent.ts`.
 *
 * The child spec is structured intent, not argv, so a backend that never
 * touches a command line can serve it too.
 */

import type { AgentUsage, Effort } from "../types.ts";

/** Live progress signalled while a child runs. */
export interface AgentProgressPatch {
  state?: "running" | "done" | "failed";
  model?: string;
  tokens?: number;
  cost?: number;
  toolCalls?: number;
  lastToolName?: string;
  /** 1-based child spawn number; > 1 means a schema retry is under way. */
  attempt?: number;
}

/** One message from the child's transcript, as the JSON event stream reports it. */
export interface ChildMessage {
  role: string;
  content?: Array<{ type: string; text?: string; name?: string }>;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: { total?: number };
  };
  model?: string;
  stopReason?: string;
  errorMessage?: string;
}

/** Resolved intent for one child, transport-independent. */
export interface ChildSpec {
  cwd: string;
  /** Model pattern or id. Undefined inherits the host's default. */
  model?: string;
  /** Reasoning effort. Undefined inherits the host's default. */
  thinking?: Effort;
  /**
   * Tool selection: `undefined` inherits the default toolset, `[]` means no
   * tools at all, a non-empty list means exactly those tools.
   */
  tools?: string[];
  /** Extra system prompt text, appended to the child's own system prompt. */
  system?: string;
}

/** What a backend reports back for one child run. */
export interface SpawnOutcome {
  messages: ChildMessage[];
  usage: AgentUsage;
  toolCalls: number;
  exitCode: number;
  stderr: string;
  /**
   * The transport failed, so no child ran and nothing was learned about this
   * call. A run must not record it as the child's verdict.
   */
  transportFailure?: boolean;
}

/**
 * The transport could not run the child at all — a dead worker, say. Distinct
 * from a child that ran and failed, because the run journals one and not the
 * other.
 */
export class BackendTransportError extends Error {}

export interface ChildRunRequest {
  prompt: string;
  spec: ChildSpec;
  /** 1-based attempt number, forwarded to progress. */
  attempt: number;
  signal?: AbortSignal;
  onProgress?: (patch: AgentProgressPatch) => void;
}

export type BackendName = "spawn" | "sdk";

export interface AgentBackend {
  readonly name: BackendName;
  /** Run one child to completion. Never throws: failure comes back as `exitCode`. */
  readonly runChild: (request: ChildRunRequest) => Promise<SpawnOutcome>;
}
