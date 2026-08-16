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
import * as path from "node:path";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { type ExtensionContext, defineTool } from "@earendil-works/pi-coding-agent";
import { parseBackendChoice, parseRailLimits } from "./resolve.ts";
import { type ReplayStore, loadJournal } from "./runtime/journal.ts";
import { extractMeta, runUltracodeScript } from "./runtime/loader.ts";
import { UltracodeRun } from "./runtime/run.ts";
import { buildSummary } from "./runtime/summary.ts";
import type { UltracodeRunRecord } from "./runtime/types.ts";
import { RunTreeComponent } from "./viewer/render.ts";
import {
  registerCancel,
  registerRun,
  unregisterCancel,
  unregisterRun,
} from "./viewer/registry.ts";

/** Per-row render state stashed on `ctx.state` (persists across re-renders). */
type RenderState = {
  component?: RunTreeComponent;
  frame?: number;
  ticker?: ReturnType<typeof setInterval>;
  expandedKey?: boolean;
};

/** Narrow `result.details` to a real run record (vs. the early-error `{ error }`). */
const isRunRecord = (d: unknown): d is UltracodeRunRecord =>
  typeof d === "object" &&
  d !== null &&
  "runId" in d &&
  Array.isArray((d as { progress?: unknown }).progress);

/** Tree density per expand state: fuller when expanded, compact when collapsed. */
const treeOpts = (expanded: boolean) =>
  expanded ? { maxAgentsPerPhase: 24 } : { maxAgentsPerPhase: 6 };

const genRunId = (): string => `uc_${crypto.randomUUID().slice(0, 11)}`;

/**
 * Open a prior run's journal for replay. An id with no usable journal is
 * refused: resuming into a live re-run of everything would bill twice over.
 */
const openReplay = (
  cwd: string,
  runId: string,
  retryFailed: boolean,
): { replay: ReplayStore; loaded: number; skipped: number } | { error: string } => {
  // Leading dot excluded so `..` cannot walk out of the runs directory.
  if (!/^\w[\w.-]*$/.test(runId)) return { error: `Not a valid ultracode run id: ${runId}` };
  const file = path.resolve(cwd, ".pi", "ultracode", "runs", runId, "journal.jsonl");
  let replay: ReplayStore;
  try {
    replay = loadJournal(file, { retryFailed });
  } catch {
    return { error: `Cannot resume ${runId}: no journal at ${file}` };
  }
  const { loaded, skipped } = replay.stats();
  if (loaded === 0) {
    return {
      error:
        `Cannot resume ${runId}: its journal holds no reusable agent results` +
        `${retryFailed ? " once resumeRetryFailed drops the failed ones" : ""}. ` +
        "Run the script without resumeFromRunId.",
    };
  }
  return { replay, loaded, skipped };
};

const PARAMS = Type.Object({
  script: Type.String({
    description:
      "A self-contained JavaScript orchestration script. Must begin with " +
      "`export const meta = { name, description, phases? }` (a pure object literal) " +
      "followed by the body. Available globals: `agent(prompt, opts?)` spawns one " +
      "child agent (pass `opts.schema` as a JSON Schema to force validated JSON, " +
      "else returns text); `parallel(tasks, opts?)` runs an array of `() => Promise` with " +
      "bounded concurrency (a thrown task yields null; pass `{ failFast: true }` to reject " +
      "on the first failure and stop scheduling); `pipeline(items, ...stages)` runs every " +
      "item through every stage with no barrier between stages, each stage called as " +
      "`(prevResult, originalItem, index)` (a stage that throws or returns null drops that " +
      "item to null and skips its remaining stages; results stay in input order); " +
      "`phase(title)` marks a phase; " +
      "`log(msg)` emits progress; `args` holds the JSON passed below. Use top-level " +
      "`await` and `return <finalValue>` — the returned value is the tool result. " +
      "agent opts: { label, phase, schema, model, effort, tools, system, agentType, cwd }.",
  }),
  args: Type.Optional(
    Type.Any({
      description: "Optional JSON value exposed to the script as the `args` global.",
    }),
  ),
  resumeFromRunId: Type.Optional(
    Type.String({
      description:
        "Run id of an earlier Ultracode run (printed in its result). The script runs again " +
        "from the top, but every agent call whose prompt and options are unchanged is served " +
        "from that run's journal instead of being spawned. Replay stops at the first call " +
        "that changed; everything after it runs live. Use this after editing a script that " +
        "partly succeeded, so the finished work is not paid for twice.",
    }),
  ),
  resumeRetryFailed: Type.Optional(
    Type.Boolean({
      description:
        "With resumeFromRunId: re-run the agents that failed in that run instead of " +
        "replaying their failures. Successful calls are still reused.",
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
  "",
  "Scripts must be replayable, so `Date.now()`, argless `new Date()` and `Math.random()`",
  "throw inside them: pass a timestamp through `args`, or stamp the result afterwards.",
  "Each run journals its agent results, so an edited script can be re-run with",
  "`resumeFromRunId` set to the previous run id to reuse the unchanged prefix.",
].join("\n");

/**
 * Build the `Ultracode` tool definition. `defaultCwd` is used when the execution
 * context does not carry one.
 */
export const createUltracodeTool = (defaultCwd: string) =>
  defineTool({
    name: "Ultracode",
    label: "Ultracode",
    description: TOOL_DESCRIPTION,
    promptSnippet:
      "Ultracode: author + run a JS script that fans out child agents (agent/parallel/phase/log) and returns one value.",
    promptGuidelines: [
      "Reach for Ultracode when a task decomposes into many independent sub-tasks whose results merge — not for a single lookup or edit.",
      "The script must `export const meta = {...}` as a pure literal and `return` its final value.",
      "No `Date.now()`, argless `new Date()` or `Math.random()` in a script — they throw, because a resumed run has to replay identically.",
      "After a partial failure, fix the script and re-run it with `resumeFromRunId` set to the failed run id rather than starting from scratch.",
    ],
    parameters: PARAMS,
    executionMode: "sequential",
    execute: async (_toolCallId, params, signal, onUpdate, ctx: ExtensionContext) => {
      // The script is host-privileged JavaScript. Its only approval gate is pi's
      // own tool-approval prompt, which shows the script before this runs; the
      // tool deliberately raises no second confirmation of its own.
      const cwd = ctx.cwd ?? defaultCwd;
      const script = params.script;

      // A ceiling the environment states badly stops the run before it starts.
      const limits = parseRailLimits();
      if ("error" in limits) {
        return { content: [{ type: "text", text: limits.error }], details: { error: limits.error } };
      }

      // Same rule for the transport: a backend nobody can read stops the run
      // rather than sending every child down a path the user did not pick.
      const backend = parseBackendChoice();
      if ("error" in backend) {
        const msg = backend.error;
        return { content: [{ type: "text", text: msg }], details: { error: msg } };
      }

      let meta;
      try {
        meta = extractMeta(script);
      } catch (e) {
        const msg = `Invalid ultracode script: ${(e as Error).message}`;
        return { content: [{ type: "text", text: msg }], details: { error: msg } };
      }

      let replay: ReplayStore | undefined;
      let resumeNote: string | undefined;
      if (params.resumeFromRunId) {
        const opened = openReplay(cwd, params.resumeFromRunId, params.resumeRetryFailed === true);
        if ("error" in opened) {
          return {
            content: [{ type: "text", text: opened.error }],
            details: { error: opened.error },
          };
        }
        replay = opened.replay;
        resumeNote =
          `  ⟲ resuming ${params.resumeFromRunId}: up to ${opened.loaded} results reused` +
          `${opened.skipped > 0 ? ` (${opened.skipped} unreadable journal lines skipped, so the replay may stop early)` : ""}`;
      }

      // Own controller, following the host signal when there is one, so
      // `/ultracodes cancel` and the overlay can stop a tool-driven run too.
      const runId = genRunId();
      const controller = new AbortController();
      const onHostAbort = (): void => controller.abort(signal?.reason);
      if (signal?.aborted) controller.abort(signal.reason);
      else signal?.addEventListener("abort", onHostAbort, { once: true });
      registerCancel(runId, () => controller.abort(new Error("canceled by user")));

      const transcript: string[] = [];
      const run = new UltracodeRun({
        runId,
        scriptPath: "<inline>",
        cwd,
        signal: controller.signal,
        replay,
        resumedFrom: params.resumeFromRunId,
        backend: backend.backend,
        ...limits,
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
      // Once per run, not once per child.
      if (backend.warning) transcript.push(`  ⚠ ${backend.warning}`);
      if (resumeNote) transcript.push(resumeNote);
      registerRun(run.record);

      try {
        const result = await runUltracodeScript(script, run.buildApi(params.args));
        // Agents fail soft, so a cancelled run still returns a value: the signal
        // decides the status, not the absence of a throw.
        const status = controller.signal.aborted ? "aborted" : "completed";
        run.finalize(status, result);
        const text = buildSummary(run, transcript, status, result);
        return { content: [{ type: "text", text }], details: run.record };
      } catch (e) {
        const status = controller.signal.aborted ? "aborted" : "failed";
        run.finalize(status, undefined, (e as Error).message);
        const text = buildSummary(run, transcript, status, undefined, (e as Error).message);
        return { content: [{ type: "text", text }], details: run.record };
      } finally {
        signal?.removeEventListener("abort", onHostAbort);
        unregisterCancel(runId);
        unregisterRun(run.record.runId);
      }
    },

    renderShell: "self",

    renderCall: (_args, theme) =>
      new Text(theme.fg("toolTitle", theme.bold("Ultracode")), 0, 0),

    renderResult: (result, options, theme, ctx) => {
      const record = result.details;
      if (!isRunRecord(record)) {
        const text = result.content?.[0]?.type === "text" ? result.content[0].text : "";
        return new Text(text, 0, 0);
      }

      const state = (ctx.state ?? {}) as RenderState;
      const expanded = options.expanded;

      let component =
        state.component ??
        (ctx.lastComponent instanceof RunTreeComponent ? ctx.lastComponent : undefined);
      if (!component || state.expandedKey !== expanded) {
        component = new RunTreeComponent(record, theme, treeOpts(expanded));
        state.expandedKey = expanded;
      }
      component.setRecord(record);
      component.setSpinnerFrame(state.frame ?? 0);
      state.component = component;

      if (options.isPartial) {
        if (!state.ticker) {
          const ticker = setInterval(() => {
            state.frame = (state.frame ?? 0) + 1;
            ctx.invalidate();
          }, 100);
          ticker.unref?.();
          state.ticker = ticker;
        }
      } else if (state.ticker) {
        clearInterval(state.ticker);
        state.ticker = undefined;
      }

      ctx.state = state;
      return component;
    },
  });

/** Compact live view streamed while the ultracode runs. */
const liveText = (name: string, transcript: string[]): string => {
  const tail = transcript.slice(-12).join("\n");
  return `▶ ${name} (running)\n${tail}`;
};
