/**
 * ultracode — dynamic ultracodes for the Pi coding agent.
 *
 * Registers `/ultracode <path> [args]` which loads a JavaScript orchestration
 * script and runs it outside the main context, giving it agent()/parallel()/
 * phase()/log() globals that fan out child `pi` agents and fan their results
 * back in. The final returned value is injected into the conversation.
 *
 * Imports are type-only and erased at load, so the extension has no runtime
 * dependencies beyond Node builtins.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionTheme,
  ExtensionUiHost,
  ExtensionWidgetContent,
} from "@oh-my-pi/pi-coding-agent";
import { extractMeta, runUltracodeScript } from "./runtime/loader.ts";
import { UltracodeRun } from "./runtime/run.ts";
import { buildSummary } from "./runtime/summary.ts";
import { createUltracodeTool } from "./tool.ts";
import { createUltracodeBrowser } from "./viewer/browser.ts";
import { RunTreeComponent } from "./viewer/render.ts";
import { registerRun, unregisterRun } from "./viewer/registry.ts";

const CANDIDATE_SUFFIXES = ["", ".js", ".mjs", ".ultracode.js"];

/** Upstream pi command contexts may carry the run's abort signal; omp's type omits it. */
const commandSignal = (ctx: ExtensionCommandContext): AbortSignal | undefined => {
  if ("signal" in ctx && ctx.signal instanceof AbortSignal) return ctx.signal;
  return undefined;
};

/** Resolve an ultracode path argument against cwd and `.pi/ultracode`. */
const resolveScriptPath = (cwd: string, arg: string): string | null => {
  const bases = [arg, path.resolve(cwd, arg), path.resolve(cwd, ".pi", "ultracode", arg)];
  for (const base of bases) {
    for (const suffix of CANDIDATE_SUFFIXES) {
      const candidate = base + suffix;
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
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
  notify: (ctx: ExtensionCommandContext, msg: string, level: "info" | "warning" | "error" = "info") => {
    try {
      (ctx.ui as { notify?: (m: string, l: string) => void })?.notify?.(msg, level);
    } catch {
      /* ignore */
    }
  },
  status: (ctx: ExtensionCommandContext, msg: string) => {
    try {
      (ctx.ui as { setStatus?: (k: string, m: string) => void })?.setStatus?.("pi-ultracode", msg);
    } catch {
      /* ignore */
    }
  },
  hasWidget: (ctx: ExtensionCommandContext): boolean =>
    typeof (ctx.ui as { setWidget?: unknown })?.setWidget === "function",
  widget: (
    ctx: ExtensionCommandContext,
    key: string,
    content: ExtensionWidgetContent,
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
  confirm: async (ctx: ExtensionCommandContext, title: string, body: string): Promise<boolean> => {
    try {
      const fn = (ctx.ui as { confirm?: (t: string, b: string) => Promise<boolean> })?.confirm;
      return fn ? await fn(title, body) : true;
    } catch {
      return true;
    }
  },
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
  const scriptPath = resolveScriptPath(ctx.cwd, pathArg);
  if (!scriptPath) {
    ui.notify(ctx, `Ultracode script not found: ${pathArg}`, "error");
    return;
  }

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
      ui.notify(ctx, "Ultracode canceled", "info");
      return;
    }
  }

  const transcript: string[] = [];
  const run = new UltracodeRun({
    runId: genRunId(),
    scriptPath,
    cwd: ctx.cwd,
    signal: commandSignal(ctx),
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
  const repaint = (): void => {
    if (useWidget) {
      ui.widget(
        ctx,
        widgetKey,
        (_ui: ExtensionUiHost, theme: ExtensionTheme) => {
          const comp = new RunTreeComponent(run.record, theme, { tail: 5 });
          comp.setSpinnerFrame(frame);
          return comp;
        },
        { placement: "belowEditor" },
      );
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
    unregisterRun(run.record.runId);
    ui.status(ctx, "");
  };

  let result: unknown;
  try {
    repaint();
    result = await runUltracodeScript(source, run.buildApi(scriptArgs));
    run.finalize("completed", result);
  } catch (e) {
    const aborted = commandSignal(ctx)?.aborted;
    run.finalize(aborted ? "aborted" : "failed", undefined, (e as Error).message);
    cleanup();
    const head = aborted ? "aborted" : "failed";
    pushResultToConversation(pi, ctx, buildSummary(run, transcript, head, undefined, (e as Error).message));
    return;
  } finally {
    clearInterval(ticker);
  }

  cleanup();
  pushResultToConversation(pi, ctx, buildSummary(run, transcript, "completed", result));
};

/** Inject the ultracode outcome into the conversation (or notify if busy). */
const pushResultToConversation = (
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  message: string,
): void => {
  const send = (pi as { sendUserMessage?: (c: string) => void }).sendUserMessage;
  try {
    if (send && ctx.isIdle?.()) send(message);
    else ui.notify(ctx, message.split("\n")[0] ?? "Ultracode finished", "info");
  } catch {
    ui.notify(ctx, message.split("\n")[0] ?? "Ultracode finished", "info");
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
      await ctx.ui.custom(createUltracodeBrowser(ctx.cwd), { overlay: true });
      return;
    } catch {
      /* fall back to the listing dump below */
    }
  }
  await listUltracodeRuns(ctx);
};

export default function ultracode(pi: ExtensionAPI): void {
  pi.registerCommand("ultracode", {
    description: "Run a dynamic ultracode script: /ultracode <path> [jsonArgs]",
    handler: (args, ctx) => runUltracodeCommand(pi, args, ctx),
  });
  pi.registerCommand("ultracodes", {
    description: "Browse ultracode runs (live + recorded)",
    handler: (_args, ctx) => browseUltracodes(ctx),
  });

  // Skip the model-facing tool inside spawned child agents to prevent an
  // ultracode from recursively launching more ultracodes.
  if (!process.env.PI_ULTRACODE_CHILD) {
    pi.registerTool(createUltracodeTool(process.cwd()));
  }
}
