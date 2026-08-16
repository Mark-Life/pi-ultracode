/**
 * ultracode — dynamic ultracodes for the Pi coding agent.
 *
 * Registers `/ultracode <path> [args]` which loads a JavaScript orchestration
 * script and runs it outside the main context, giving it agent()/parallel()/
 * phase()/log() globals that fan out child `pi` agents and fan their results
 * back in. The final returned value is injected into the conversation.
 *
 * `--resume <runId>` re-runs a script against an earlier run's journal, so the
 * unchanged prefix of agent calls is served from disk instead of respawned.
 *
 * Host imports are type-only and erased at load; the single runtime dependency
 * is `typebox`, used by the tool parameter schema.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import type { Component, TUI } from "@earendil-works/pi-tui";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { extractMeta, runUltracodeScript } from "./runtime/loader.ts";
import { UltracodeRun } from "./runtime/run.ts";
import { buildSummary } from "./runtime/summary.ts";
import {
  type PriorRun,
  USAGE,
  loadPriorRun,
  parseArgs,
  parseBackendChoice,
  parseRailLimits,
  resolveScript,
} from "./resolve.ts";
import { createUltracodeTool } from "./tool.ts";
import { createUltracodeBrowser } from "./viewer/browser.ts";
import { RunTreeComponent } from "./viewer/render.ts";
import {
  cancelRun,
  listCancellableRuns,
  registerCancel,
  registerRun,
  unregisterCancel,
  unregisterRun,
} from "./viewer/registry.ts";

const genRunId = (): string => `uc_${crypto.randomUUID().slice(0, 11)}`;

/** Best-effort UI helpers (UIContext surface varies by Pi mode). */
const ui = {
  notify: (ctx: ExtensionContext, msg: string, level: "info" | "warning" | "error" = "info") => {
    try {
      (ctx.ui as { notify?: (m: string, l: string) => void })?.notify?.(msg, level);
    } catch {
      /* ignore */
    }
  },
  status: (ctx: ExtensionContext, msg: string) => {
    try {
      (ctx.ui as { setStatus?: (k: string, m: string) => void })?.setStatus?.("pi-ultracode", msg);
    } catch {
      /* ignore */
    }
  },
  hasWidget: (ctx: ExtensionContext): boolean =>
    typeof (ctx.ui as { setWidget?: unknown })?.setWidget === "function",
  widget: (
    ctx: ExtensionContext,
    key: string,
    content: ((tui: TUI, theme: Theme) => Component & { dispose?(): void }) | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ) => {
    try {
      (
        ctx.ui as {
          setWidget?: (k: string, c: typeof content, o?: typeof options) => void;
        }
      )?.setWidget?.(key, content, options);
    } catch {
      /* ignore */
    }
  },
  /** Fails closed: an unavailable or throwing dialog counts as "no". */
  confirm: async (ctx: ExtensionContext, title: string, body: string): Promise<boolean> => {
    try {
      const fn = (ctx.ui as { confirm?: (t: string, b: string) => Promise<boolean> })?.confirm;
      return fn ? await fn(title, body) : false;
    } catch {
      return false;
    }
  },
  select: async (ctx: ExtensionContext, title: string, options: string[]) => {
    try {
      const fn = (ctx.ui as { select?: (t: string, o: string[]) => Promise<string | undefined> })
        ?.select;
      return fn ? await fn(title, options) : undefined;
    } catch {
      return undefined;
    }
  },
};

/** Abort a live `/ultracode` run. Returns false when that run is not live. */
export const cancelUltracodeRun = cancelRun;

export { listCancellableRuns };

/** Cancel a named run, the only live one, or one picked from a dialog. */
const cancelUltracodes = async (ctx: ExtensionContext, runId?: string): Promise<void> => {
  const ids = listCancellableRuns();
  if (ids.length === 0) {
    ui.notify(ctx, "No cancellable ultracode runs", "info");
    return;
  }
  const target = runId ?? (ids.length === 1 ? ids[0] : await ui.select(ctx, "Cancel ultracode", ids));
  if (!target) return;
  const canceled = cancelUltracodeRun(target);
  ui.notify(
    ctx,
    canceled ? `Canceling ${target}…` : `Not a live ultracode run: ${target}`,
    canceled ? "info" : "warning",
  );
};

const runUltracodeCommand = async (
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> => {
  if (!args.trim()) {
    ui.notify(ctx, USAGE, "warning");
    return;
  }

  const { pathArg, scriptArgs, resumeFrom, retryFailed, error } = parseArgs(args);
  if (error) {
    ui.notify(ctx, error, "error");
    return;
  }

  // Before anything is spawned: a ceiling the environment states badly stops
  // the run rather than quietly reverting to the default.
  const limits = parseRailLimits();
  if ("error" in limits) {
    ui.notify(ctx, limits.error, "error");
    return;
  }
  // Same rule for the transport: a backend nobody can read stops the run rather
  // than sending every child down a path the user did not pick.
  const backend = parseBackendChoice();
  if ("error" in backend) {
    ui.notify(ctx, backend.error, "error");
    return;
  }
  if (pathArg === undefined && !resumeFrom) {
    ui.notify(ctx, USAGE, "warning");
    return;
  }

  let prior: PriorRun | undefined;
  if (resumeFrom) {
    const loaded = loadPriorRun(ctx.cwd, resumeFrom, retryFailed);
    if ("error" in loaded) {
      ui.notify(ctx, loaded.error, "error");
      return;
    }
    prior = loaded;
  }

  const script = resolveScript(ctx.cwd, pathArg, prior);
  if ("error" in script) {
    ui.notify(ctx, script.error, "error");
    return;
  }
  if (script.note) ui.notify(ctx, script.note, "warning");
  const scriptPath = script.path;
  const source = script.source;
  // A resume with no JSON tail replays the prior run's args too.
  const effectiveArgs = scriptArgs ?? prior?.args;

  let meta;
  try {
    meta = extractMeta(source);
  } catch (e) {
    ui.notify(ctx, `Invalid ultracode: ${(e as Error).message}`, "error");
    return;
  }

  const needConfirm = ctx.hasUI && !process.env.PI_ULTRACODE_NO_CONFIRM;
  if (needConfirm) {
    const phaseList = (meta.phases ?? [])
      .map((p) => `  • ${p.title}${p.detail ? ` — ${p.detail}` : ""}`)
      .join("\n");
    const resumeLine = prior
      ? `\nResuming ${prior.runId}: up to ${prior.loaded} journaled agent results will be reused` +
        `${prior.skipped > 0 ? ` (${prior.skipped} unreadable lines skipped, so the replay may stop early)` : ""}.\n`
      : "";
    const proceed = await ui.confirm(
      ctx,
      `Run ultracode: ${meta.name}?`,
      `${meta.description}\n${phaseList ? `\nPhases:\n${phaseList}\n` : ""}${resumeLine}\nThis spawns child pi agents and consumes tokens.`,
    );
    if (!proceed) {
      ui.notify(
        ctx,
        "Ultracode canceled: not confirmed (set PI_ULTRACODE_NO_CONFIRM=1 to skip the prompt)",
        "info",
      );
      return;
    }
  }

  // Extension commands usually get no host signal, so the run owns its own
  // controller and merely follows the host one when it exists.
  const runId = genRunId();
  const controller = new AbortController();
  const hostSignal = ctx.signal;
  const onHostAbort = (): void => controller.abort(hostSignal?.reason);
  if (hostSignal?.aborted) controller.abort(hostSignal.reason);
  else hostSignal?.addEventListener("abort", onHostAbort, { once: true });
  registerCancel(runId, () => controller.abort(new Error("canceled by user")));

  const transcript: string[] = [];
  const run = new UltracodeRun({
    runId,
    scriptPath,
    cwd: ctx.cwd,
    signal: controller.signal,
    replay: prior?.replay,
    resumedFrom: prior?.runId,
    backend: backend.backend,
    ...limits,
    emit: (line) => {
      transcript.push(line);
      const last = line.trim();
      if (last) ui.status(ctx, `${meta.name}: ${run.record.agentCount} agents · ${run.record.totalTokens} tok`);
      if (line.startsWith("▸")) ui.notify(ctx, last, "info");
    },
  });
  run.setMeta(meta);
  run.saveScript(source);
  // Once per run, not once per child.
  if (backend.warning) {
    transcript.push(`  ⚠ ${backend.warning}`);
    ui.notify(ctx, backend.warning, "warning");
  }
  registerRun(run.record);

  ui.notify(
    ctx,
    `▶ ${meta.name} (${run.record.runId}${prior ? `, resumed from ${prior.runId}` : ""})`,
    "info",
  );

  const widgetKey = `pi-ultracode:${run.record.runId}`;
  const useWidget = ctx.mode === "tui" && ui.hasWidget(ctx);
  let frame = 0;
  let tree: RunTreeComponent | undefined;
  // One component for the whole run so its render cache survives repaints.
  const treeFactory = (_tui: TUI, theme: Theme): Component => {
    tree ??= new RunTreeComponent(run.record, theme);
    tree.setSpinnerFrame(frame);
    return tree;
  };
  const repaint = (): void => {
    if (useWidget) {
      ui.widget(ctx, widgetKey, treeFactory, { placement: "belowEditor" });
    } else {
      ui.status(ctx, `${meta.name}: ${run.record.agentCount} agents · ${run.record.totalTokens} tok`);
    }
  };
  const ticker = setInterval(() => {
    frame++;
    repaint();
  }, 100);
  ticker.unref?.();

  /** Tear down the live widget + ticker and drop the run from the registry. */
  const cleanup = (): void => {
    clearInterval(ticker);
    repaint();
    if (useWidget) ui.widget(ctx, widgetKey, undefined);
    unregisterCancel(runId);
    hostSignal?.removeEventListener("abort", onHostAbort);
    unregisterRun(run.record.runId);
    ui.status(ctx, "");
  };

  let result: unknown;
  try {
    repaint();
    result = await runUltracodeScript(source, run.buildApi(effectiveArgs));
  } catch (e) {
    const head = controller.signal.aborted ? "aborted" : "failed";
    run.finalize(head, undefined, (e as Error).message);
    cleanup();
    pushResultToConversation(pi, ctx, buildSummary(run, transcript, head, undefined, (e as Error).message));
    return;
  } finally {
    clearInterval(ticker);
  }

  // Agents fail soft, so a cancelled run can still return a value: the signal,
  // not the absence of a throw, decides the status.
  const head = controller.signal.aborted ? "aborted" : "completed";
  run.finalize(head, result);
  cleanup();
  pushResultToConversation(pi, ctx, buildSummary(run, transcript, head, result));
};

/**
 * Inject the ultracode outcome into the conversation. While the agent is
 * streaming the whole message is queued as a follow-up rather than shrunk to a
 * notification, so the run output is never lost to a busy moment.
 */
const pushResultToConversation = (
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  message: string,
): void => {
  const headline = message.split("\n")[0] ?? "Ultracode finished";
  if (typeof pi.sendUserMessage !== "function") {
    ui.notify(ctx, headline, "info");
    return;
  }
  try {
    if (ctx.isIdle?.()) {
      pi.sendUserMessage(message);
      return;
    }
    pi.sendUserMessage(message, { deliverAs: "followUp" });
    ui.notify(ctx, `${headline} — result queued until the agent is idle`, "info");
  } catch {
    ui.notify(ctx, headline, "info");
  }
};

/** List recorded ultracode runs under `.pi/ultracode/runs`. */
const listUltracodeRuns = async (ctx: ExtensionCommandContext): Promise<void> => {
  const dir = path.resolve(ctx.cwd, ".pi", "ultracode", "runs");
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    ui.notify(ctx, "No ultracode runs yet", "info");
    return;
  }
  const rows: string[] = [];
  for (const id of entries) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, id, "run.json"), "utf8"));
      rows.push(
        `${rec.runId}  ${rec.status}  ${rec.ultracodeName}  ` +
          `${rec.agentCount} agents · ${rec.totalTokens} tok · $${(rec.totalCost ?? 0).toFixed(4)}`,
      );
    } catch {
      /* skip incomplete */
    }
  }
  ui.notify(ctx, rows.length ? rows.join("\n") : "No completed runs", "info");
};

/**
 * Open the `/ultracodes` overlay browser in TUI mode, falling back to the
 * notify-dump listing in headless/json/rpc or when `custom` is unavailable.
 */
const browseUltracodes = async (ctx: ExtensionCommandContext): Promise<void> => {
  if (ctx.mode === "tui" && typeof ctx.ui?.custom === "function") {
    try {
      await ctx.ui.custom(createUltracodeBrowser(ctx.cwd), {
        overlay: true,
        overlayOptions: { width: "80%", maxHeight: "80%" },
      });
      return;
    } catch {
      /* fall back to the listing dump below */
    }
  }
  await listUltracodeRuns(ctx);
};

/** `/ultracodes` : browse runs, or `cancel [runId]` to stop a live one. */
const ultracodesCommand = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
  const [verb, runId] = args.trim().split(/\s+/);
  if (verb === "cancel") return cancelUltracodes(ctx, runId);
  return browseUltracodes(ctx);
};

export default function ultracode(pi: ExtensionAPI): void {
  pi.registerCommand("ultracode", {
    description:
      "Run a dynamic ultracode script: /ultracode <path> [jsonArgs] " +
      "[--resume <runId>] [--retry-failed]",
    handler: (args, ctx) => runUltracodeCommand(pi, args, ctx),
  });
  pi.registerCommand("ultracodes", {
    description: "Browse ultracode runs (live + recorded), or `cancel [runId]`",
    handler: (args, ctx) => ultracodesCommand(args, ctx),
  });
  pi.registerShortcut("ctrl+shift+u", {
    description: "Cancel a running ultracode",
    handler: (ctx) => cancelUltracodes(ctx),
  });

  // Skip the model-facing tool inside spawned child agents to prevent an
  // ultracode from recursively launching more ultracodes.
  if (!process.env.PI_ULTRACODE_CHILD) {
    pi.registerTool(createUltracodeTool(process.cwd()));
  }
}
