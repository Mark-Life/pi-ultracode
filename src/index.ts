/**
 * ultracode — dynamic ultracodes for the Pi coding agent.
 *
 * Registers `/ultracode <path> [args]` which loads a JavaScript orchestration
 * script and runs it outside the main context, giving it agent()/parallel()/
 * phase()/log() globals that fan out child `pi` agents and fan their results
 * back in. The final returned value is injected into the conversation.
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

const CANDIDATE_SUFFIXES = ["", ".js", ".mjs", ".ultracode.js"];

const ALLOW_OUTSIDE_ENV = "PI_ULTRACODE_ALLOW_OUTSIDE";

/** Real path of `p`, falling back to `p` itself when it cannot be resolved. */
const realOrSelf = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

/** True when `target` is a strict descendant of `root`. */
const isInside = (root: string, target: string): boolean => {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/**
 * Resolve an ultracode path argument against cwd and `.pi/ultracode`. Scripts
 * run as host-privileged JavaScript, so anything resolving (through symlinks)
 * outside cwd is refused unless the caller opts in via the environment.
 */
const resolveScriptPath = (cwd: string, arg: string): { path: string } | { error: string } => {
  const root = realOrSelf(path.resolve(cwd));
  const bases = [path.resolve(cwd, arg), path.resolve(cwd, ".pi", "ultracode", arg)];
  for (const base of bases) {
    for (const suffix of CANDIDATE_SUFFIXES) {
      const candidate = base + suffix;
      try {
        if (!fs.statSync(candidate).isFile()) continue;
      } catch {
        continue;
      }
      const real = realOrSelf(candidate);
      if (process.env[ALLOW_OUTSIDE_ENV] === "1" || isInside(root, real)) return { path: real };
      return {
        error:
          `Refusing to run ${candidate}: it resolves to ${real}, outside ${root}. ` +
          `Set ${ALLOW_OUTSIDE_ENV}=1 to allow scripts from outside the working directory.`,
      };
    }
  }
  return { error: `Ultracode script not found: ${arg}` };
};

/** Split the raw command args into a script path and optional JSON args. */
const parseArgs = (raw: string): { pathArg: string; scriptArgs: unknown } => {
  const trimmed = raw.trim();
  const match = /^(\S+)\s*([\s\S]*)$/.exec(trimmed);
  if (!match) return { pathArg: trimmed, scriptArgs: undefined };
  const pathArg = match[1]!;
  const rest = match[2]!.trim();
  if (!rest) return { pathArg, scriptArgs: undefined };
  try {
    return { pathArg, scriptArgs: JSON.parse(rest) };
  } catch {
    return { pathArg, scriptArgs: rest };
  }
};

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
    ui.notify(ctx, "Usage: /ultracode <path> [jsonArgs]", "warning");
    return;
  }

  const { pathArg, scriptArgs } = parseArgs(args);
  const resolved = resolveScriptPath(ctx.cwd, pathArg);
  if ("error" in resolved) {
    ui.notify(ctx, resolved.error, "error");
    return;
  }
  const scriptPath = resolved.path;

  let source: string;
  try {
    source = fs.readFileSync(scriptPath, "utf8");
  } catch (e) {
    ui.notify(ctx, `Cannot read ${scriptPath}: ${(e as Error).message}`, "error");
    return;
  }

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
    const proceed = await ui.confirm(
      ctx,
      `Run ultracode: ${meta.name}?`,
      `${meta.description}\n${phaseList ? `\nPhases:\n${phaseList}\n` : ""}\nThis spawns child pi agents and consumes tokens.`,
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
    emit: (line) => {
      transcript.push(line);
      const last = line.trim();
      if (last) ui.status(ctx, `${meta.name}: ${run.record.agentCount} agents · ${run.record.totalTokens} tok`);
      if (line.startsWith("▸")) ui.notify(ctx, last, "info");
    },
  });
  run.setMeta(meta);
  run.saveScript(source);
  registerRun(run.record);

  ui.notify(ctx, `▶ ${meta.name} (${run.record.runId})`, "info");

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
    result = await runUltracodeScript(source, run.buildApi(scriptArgs));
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
    description: "Run a dynamic ultracode script: /ultracode <path> [jsonArgs]",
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
