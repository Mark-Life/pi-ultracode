/**
 * Shared summary formatting for a finished (or failed) ultracode run.
 *
 * Used by both the `/ultracode` command (injects into the conversation) and the
 * model-facing `Ultracode` tool (returns as the tool result), so the framing is
 * identical across entry points.
 */

import type { UltracodeRun } from "./run.ts";

/** Compose a compact, model-readable summary of an ultracode run. */
export const buildSummary = (
  run: UltracodeRun,
  transcript: string[],
  status: string,
  result?: unknown,
  error?: string,
): string => {
  const r = run.record;
  const header =
    `Ultracode "${r.ultracodeName}" ${status} — ${r.agentCount} agents, ` +
    `${r.totalTokens} tokens, $${r.totalCost.toFixed(4)}, ${Math.round((r.durationMs ?? 0) / 1000)}s` +
    ` (run ${r.runId}).`;
  const parts = [header, "", "Progress:", transcript.join("\n").trim() || "(no output)"];
  if (error) parts.push("", `Error: ${error}`);
  if (result !== undefined) {
    const json = JSON.stringify(result, null, 2);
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
