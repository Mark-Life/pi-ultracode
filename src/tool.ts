/**
 * The model-facing `Ultracode` tool.
 *
 * This is what makes ultracodes *dynamic*: the model authors a JavaScript
 * orchestration script inline and calls this tool to run it outside the main
 * context. The script gets the same injected globals as `/ultracode`
 * (agent/parallel/phase/log/args), and its final `return` value comes back as
 * the tool result — no file on disk required.
 */

import * as crypto from "node:crypto";
import { Type } from "@oh-my-pi/omptype/typebox";
import type {
  ExtensionContext,
  ExtensionRows,
  ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import { wrap } from "@oh-my-pi/pi-tui/text/width";
import { extractMeta, runUltracodeScript } from "./runtime/loader.ts";
import { UltracodeRun } from "./runtime/run.ts";
import { buildSummary } from "./runtime/summary.ts";
import type { UltracodeRunRecord } from "./runtime/types.ts";
import { RunTreeComponent } from "./viewer/render.ts";
import { registerRun, unregisterRun } from "./viewer/registry.ts";

/** Narrow `result.details` to a real run record (vs. the early-error `{ error }`). */
const isRunRecord = (d: unknown): d is UltracodeRunRecord =>
  typeof d === "object" &&
  d !== null &&
  "runId" in d &&
  Array.isArray((d as { progress?: unknown }).progress);

/** Tail/cap tuning per expand state: fuller tree expanded, compact when collapsed. */
const treeOpts = (expanded: boolean): { tail: number; maxAgentsPerPhase: number } =>
  expanded ? { tail: 8, maxAgentsPerPhase: 24 } : { tail: 2, maxAgentsPerPhase: 6 };

const genRunId = (): string => `uc_${crypto.randomUUID().slice(0, 11)}`;

const PARAMS = Type.Object({
  script: Type.String({
    description:
      "A self-contained JavaScript orchestration script. Must begin with " +
      "`export const meta = { name, description, phases? }` (a pure object literal) " +
      "followed by the body. Available globals: `agent(prompt, opts?)` spawns one " +
      "child agent (pass `opts.schema` as a JSON Schema to force validated JSON, " +
      "else returns text); `parallel(tasks, opts?)` runs an array of `() => Promise` with " +
      "bounded concurrency (a thrown task yields null; pass `{ failFast: true }` to reject " +
      "on the first failure and stop scheduling); `phase(title)` marks a phase; " +
      "`log(msg)` emits progress; `args` holds the JSON passed below. Use top-level " +
      "`await` and `return <finalValue>` — the returned value is the tool result. " +
      "agent opts: { label, phase, schema, model, effort, tools, system, agentType, cwd }.",
  }),
  args: Type.Optional(
    Type.Any({
      description: "Optional JSON value exposed to the script as the `args` global.",
    }),
  ),
});

const TOOL_DESCRIPTION = [
  "Run a dynamic ultracode: author a JavaScript orchestration script and execute it",
  "OUTSIDE the main context. Use this to fan out work across many isolated child",
  "agents and fan their results back into one value — codebase audits, multi-area",
  "review with independent verification, design panels, staged migrations, anything",
  "where parallel sub-agents plus a deterministic control structure (loops, phases,",
  "map/verify) beats doing it inline.",
  "",
  "The script runs in an async function with only the ultracode globals bound. Keep",
  "intermediate results in plain variables; push all side effects into spawned",
  "agents (they run with their own tools/permissions). Return one final value.",
].join("\n");

/**
 * Build the `Ultracode` tool definition. `defaultCwd` is used when the execution
 * context does not carry one.
 */
export const createUltracodeTool = (defaultCwd: string): ToolDefinition<typeof PARAMS> => ({
    name: "Ultracode",
    label: "Ultracode",
    description: TOOL_DESCRIPTION,
    parameters: PARAMS,
    // omp mounts discoverable tools as bash commands by default; keep the
    // model-facing tool top-level so scripts can be passed as structured JSON.
    loadMode: "essential",
    execute: async (_toolCallId, params, signal, onUpdate, ctx: ExtensionContext) => {
      const cwd = ctx.cwd ?? defaultCwd;
      const script = params.script;

      let meta;
      try {
        meta = extractMeta(script);
      } catch (e) {
        const msg = `Invalid ultracode script: ${(e as Error).message}`;
        return { content: [{ type: "text", text: msg }], details: { error: msg } };
      }

      const transcript: string[] = [];
      const run = new UltracodeRun({
        runId: genRunId(),
        scriptPath: "<inline>",
        cwd,
        signal,
        emit: (line) => {
          transcript.push(line);
          onUpdate?.({
            content: [{ type: "text", text: liveText(meta.name, transcript) }],
            details: run.record,
          });
        },
      });
      run.setMeta(meta);
      run.saveScript(script);
      registerRun(run.record);

      try {
        const result = await runUltracodeScript(script, run.buildApi(params.args));
        run.finalize("completed", result);
        const text = buildSummary(run, transcript, "completed", result);
        return { content: [{ type: "text", text }], details: run.record };
      } catch (e) {
        const aborted = signal?.aborted;
        const status = aborted ? "aborted" : "failed";
        run.finalize(status, undefined, (e as Error).message);
        const text = buildSummary(run, transcript, status, undefined, (e as Error).message);
        return { content: [{ type: "text", text }], details: run.record };
      } finally {
        unregisterRun(run.record.runId);
      }
    },

    renderCall: (_args, _options, theme): ExtensionRows => ({
      render: () => [theme.fg("toolTitle", theme.bold("Ultracode"))],
    }),

    renderResult: (result, options, theme): ExtensionRows => {
      const record = result.details;
      if (!isRunRecord(record)) {
        const text = result.content?.[0]?.type === "text" ? result.content[0].text : "";
        return { render: (width) => (text ? wrap(text, width) : []) };
      }
      const component = new RunTreeComponent(record, theme, treeOpts(options.expanded));
      component.setSpinnerFrame(options.spinnerFrame ?? 0);
      return component;
    },
});

/** Compact live view streamed while the ultracode runs. */
const liveText = (name: string, transcript: string[]): string => {
  const tail = transcript.slice(-12).join("\n");
  return `▶ ${name} (running)\n${tail}`;
};
