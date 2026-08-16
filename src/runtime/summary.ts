/**
 * Shared summary formatting for a finished (or failed) ultracode run.
 *
 * Used by both the `/ultracode` command (injects into the conversation) and the
 * model-facing `Ultracode` tool (returns as the tool result), so the framing is
 * identical across entry points.
 */

import type { UltracodeRun } from "./run.ts";

const asJson = (value: unknown): string => {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch (e) {
    return `(result could not be serialized: ${(e as Error).message})`;
  }
};

/** Compose a compact, model-readable summary of an ultracode run. */
export const buildSummary = (
  run: UltracodeRun,
  transcript: string[],
  status: string,
  result?: unknown,
  error?: string,
): string => {
  const r = run.record;
  const agents = run.agentOutcomes();
  // Agents fail soft (agent() resolves null), so a script can run to the end with
  // nothing usable behind it. Report that as failed rather than completed.
  const allFailed = agents.total > 0 && agents.done === 0;
  const effectiveStatus = status === "completed" && allFailed ? "failed" : status;
  const counts =
    `${r.agentCount} agents` +
    (agents.replayed > 0 ? ` (${agents.replayed} replayed)` : "") +
    (agents.failed > 0 ? ` (${agents.failed} failed)` : "") +
    (agents.unfinished > 0 ? ` (${agents.unfinished} unfinished)` : "");
  const runRef =
    `run ${r.runId}${r.resumedFrom ? `, resumed from ${r.resumedFrom}` : ""}` +
    `${r.backend ? `, ${r.backend} backend` : ""}`;
  const header =
    `Ultracode "${r.ultracodeName}" ${effectiveStatus} — ${counts}, ` +
    `${r.totalTokens} tokens, $${r.totalCost.toFixed(4)}, ${Math.round((r.durationMs ?? 0) / 1000)}s` +
    ` (${runRef}).`;
  const parts = [header, "", "Progress:", transcript.join("\n").trim() || "(no output)"];
  if (allFailed) {
    parts.push("", `Error: every agent failed (${agents.total}); any result below is not backed by agent output.`);
  }
  if (error) parts.push("", `Error: ${error}`);
  if (result !== undefined) {
    const json = asJson(result);
    parts.push(
      "",
      "Result:",
      json.length > 12000
        ? `${json.slice(0, 12000)}\n… (truncated; full result in ${run.runDir()})`
        : json,
    );
  }
  parts.push("", `Artifacts: ${run.runDir()}`);
  return parts.join("\n");
};
