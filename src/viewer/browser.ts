/**
 * Surface 3: the `/ultracodes` overlay browser. Entry view is a run picker of
 * merged live (registry) + on-disk runs; opening a row drills into a navigable
 * two-pane "Phases | Agents" UltracodeView (with an agent detail sub-view) built
 * on `renderUltracodePanes`. Consumed by `ctx.ui.custom` as a focusable overlay.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionRows,
  ExtensionTheme,
  ExtensionUiHost,
  KeybindingsManager,
} from "@oh-my-pi/pi-coding-agent";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type {
  AgentProgress,
  PhaseProgress,
  UltracodeRunRecord,
} from "../runtime/types.ts";
import { getActiveRun, listActiveRuns } from "./registry.ts";
import { runStatusIcon } from "./icons.ts";
import { box, fmtElapsed } from "./layout.ts";
import { renderUltracodePanes } from "./panes.ts";

const MAX_VISIBLE_ROWS = 12;
const REFRESH_MS = 200;
const AGENT_WINDOW = 18;
const PREVIEW_LINES = 8;

/** Clip one line to width, ANSI-safe, skipping work when it already fits. */
const clip = (line: string, width: number): string =>
  visibleWidth(line) > width ? truncate(line, Math.max(0, width)) : line;

/** Clamp a number into the inclusive [lo, hi] range. */
const clamp = (v: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, v));

/**
 * Map raw terminal input to a logical key name. Handles plain bytes, legacy
 * arrows, and the CSI-u forms omp's kitty keyboard mode emits for escape,
 * enter, tab and modified keys.
 */
const keyName = (data: string): string | undefined => {
  const csi = /^\x1b\[(\d+)(?::\d+)*(?:;\d+(?::\d+)?)?u$/.exec(data);
  if (csi) {
    const cp = Number(csi[1]);
    if (cp === 27) return "escape";
    if (cp === 13) return "enter";
    if (cp === 9) return "tab";
    if (cp >= 32 && cp < 127) return String.fromCodePoint(cp);
    return undefined;
  }
  if (data === "\x1b") return "escape";
  if (data === "\r" || data === "\n" || data === "\x1bOM") return "enter";
  if (data === "\t") return "tab";
  const arrow = /^(?:\x1b\[(?:1;\d+(?::\d+)?)?|\x1bO)([ABCD])$/.exec(data);
  if (arrow) return { A: "up", B: "down", C: "right", D: "left" }[arrow[1]!];
  return data.length === 1 ? data : undefined;
};

/** Compact token formatter: 1234 -> "1.2k", 2_000_000 -> "2.0M". */
const fmtTokens = (n: number): string => {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
};

/** Whole elapsed seconds for a run (finished -> durationMs, else wall clock). */
const elapsedSecs = (rec: UltracodeRunRecord): number =>
  Math.round((rec.durationMs ?? Date.now() - rec.startTime) / 1000);

/** Ordered phase entries of a run. */
const phasesOf = (record: UltracodeRunRecord): PhaseProgress[] =>
  record.progress.filter((e): e is PhaseProgress => e.type === "ultracode_phase");

/** Agents belonging to a given phase (by the phase's `index` field). */
const agentsInPhase = (
  record: UltracodeRunRecord,
  phaseIndex: number,
): AgentProgress[] =>
  record.progress.filter(
    (e): e is AgentProgress => e.type === "ultracode_agent" && e.phaseIndex === phaseIndex,
  );

/** Read recent on-disk run records, parsing defensively and skipping bad ones. */
const readDiskRuns = (cwd: string): UltracodeRunRecord[] => {
  const dir = path.resolve(cwd, ".pi", "ultracode", "runs");
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const runs: UltracodeRunRecord[] = [];
  for (const id of entries) {
    try {
      const rec = JSON.parse(
        fs.readFileSync(path.join(dir, id, "run.json"), "utf8"),
      ) as UltracodeRunRecord;
      if (rec && typeof rec.runId === "string") runs.push(rec);
    } catch {
      /* skip incomplete/corrupt */
    }
  }
  return runs;
};

/** Merge live + on-disk runs (live wins), dedupe by runId, newest first. */
const mergeRuns = (cwd: string): UltracodeRunRecord[] => {
  const byId = new Map<string, UltracodeRunRecord>();
  for (const rec of readDiskRuns(cwd)) byId.set(rec.runId, rec);
  for (const rec of listActiveRuns()) byId.set(rec.runId, rec);
  return [...byId.values()].sort((a, b) => b.startTime - a.startTime);
};

/** One-line picker label for a run row. */
const rowLabel = (rec: UltracodeRunRecord, theme: ExtensionTheme): string =>
  `${runStatusIcon(rec.status, theme)} ${rec.ultracodeName}  ` +
  `${rec.agentCount} agents · ${fmtTokens(rec.totalTokens)} tok · ` +
  `$${(rec.totalCost ?? 0).toFixed(4)} · ${elapsedSecs(rec)}s`;

/** Theme color for an agent's lifecycle state. */
const stateColor = (state: AgentProgress["state"]): string =>
  state === "done" ? "success" : state === "failed" ? "error" : state === "running" ? "accent" : "dim";

/**
 * Word-wrap plain (un-styled) preview text to `width`, capped at `maxLines`,
 * breaking over-long words by hard clipping. Returns at most `maxLines` rows.
 */
const wrapPreview = (text: string, width: number, maxLines: number): string[] => {
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const cand = cur ? `${cur} ${w}` : w;
    if (visibleWidth(cand) <= width) {
      cur = cand;
    } else {
      if (cur) lines.push(cur);
      cur = visibleWidth(w) > width ? truncate(w, width) : w;
    }
    if (lines.length >= maxLines) break;
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  return lines.slice(0, maxLines);
};

/** Build the bordered detail rows for one agent. */
const agentDetailRows = (a: AgentProgress, theme: ExtensionTheme, innerWidth: number): string[] => {
  const rows: string[] = [];
  rows.push(theme.bold(theme.fg("text", a.label)));
  rows.push(
    `${theme.fg("muted", "state ")}${theme.fg(stateColor(a.state), a.state)}` +
      `   ${theme.fg("muted", "model ")}${theme.fg("dim", a.model ?? "—")}`,
  );
  const dur = a.durationMs ?? (a.startedAt ? Date.now() - a.startedAt : 0);
  rows.push(
    theme.fg(
      "muted",
      `${fmtTokens(a.tokens ?? 0)} tok · $${(a.cost ?? 0).toFixed(4)} · ` +
        `${a.toolCalls ?? 0} tools · ${fmtElapsed(dur)}`,
    ),
  );
  rows.push("");
  if (a.promptPreview) {
    rows.push(theme.fg("accent", "Prompt"));
    for (const l of wrapPreview(a.promptPreview, innerWidth, PREVIEW_LINES)) {
      rows.push(theme.fg("dim", l));
    }
    rows.push("");
  }
  if (a.error) {
    rows.push(theme.fg("error", "Error"));
    for (const l of wrapPreview(a.error, innerWidth, PREVIEW_LINES)) {
      rows.push(theme.fg("error", l));
    }
  } else if (a.resultPreview) {
    rows.push(theme.fg("accent", "Result"));
    for (const l of wrapPreview(a.resultPreview, innerWidth, PREVIEW_LINES)) {
      rows.push(theme.fg("text", l));
    }
  }
  return rows;
};

/**
 * Navigable two-pane viewer for ONE run. Holds a live record reference (mutated
 * in place during a run) and re-reads it each paint so progress animates. `mode`
 * toggles between the panes and a per-agent detail sub-view; `onExit` runs on
 * `esc` from the panes (return to the picker or close the overlay).
 */
export class UltracodeView implements ExtensionRows {
  private focusedPane: "phases" | "agents" = "phases";
  private phaseIdx = 0;
  private agentIdx = 0;
  private mode: "panes" | "detail" = "panes";
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly record: UltracodeRunRecord,
    private readonly theme: ExtensionTheme,
    private readonly ui: ExtensionUiHost,
    private readonly onExit: () => void,
  ) {
    this.timer = setInterval(() => this.ui.requestRender(), REFRESH_MS);
    this.timer.unref?.();
  }

  /** Agents under the currently selected phase (empty when no phases). */
  private phaseAgents = (): AgentProgress[] => {
    const phase = phasesOf(this.record)[this.phaseIdx];
    return phase ? agentsInPhase(this.record, phase.index) : [];
  };

  /** Clamp the navigation cursors against the (possibly grown) live record. */
  private reclamp = (): void => {
    const phases = phasesOf(this.record);
    this.phaseIdx = clamp(this.phaseIdx, 0, Math.max(0, phases.length - 1));
    this.agentIdx = clamp(this.agentIdx, 0, Math.max(0, this.phaseAgents().length - 1));
  };

  handleInput(data: string): void {
    const key = keyName(data)?.toLowerCase();
    if (this.mode === "detail") {
      if (key === "escape") {
        this.mode = "panes";
        this.ui.requestRender();
      }
      return;
    }

    if (key === "escape") {
      this.onExit();
      return;
    }
    if (key === "up" || key === "k" || key === "down" || key === "j") {
      const delta = key === "up" || key === "k" ? -1 : 1;
      if (this.focusedPane === "phases") {
        const phases = phasesOf(this.record);
        this.phaseIdx = clamp(this.phaseIdx + delta, 0, Math.max(0, phases.length - 1));
        this.agentIdx = 0;
      } else {
        const max = Math.max(0, this.phaseAgents().length - 1);
        this.agentIdx = clamp(this.agentIdx + delta, 0, max);
      }
      this.ui.requestRender();
      return;
    }
    if (key === "right" || key === "tab" || key === "l") {
      this.focusedPane = "agents";
      this.reclamp();
      this.ui.requestRender();
      return;
    }
    if (key === "left" || key === "h") {
      this.focusedPane = "phases";
      this.ui.requestRender();
      return;
    }
    if (key === "enter" && this.focusedPane === "agents" && this.phaseAgents()[this.agentIdx]) {
      this.mode = "detail";
      this.ui.requestRender();
    }
  }

  render(width: number): string[] {
    this.reclamp();
    if (this.mode === "detail") {
      const agent = this.phaseAgents()[this.agentIdx];
      if (!agent) {
        this.mode = "panes";
      } else {
        const inner = Math.max(8, width - 4);
        const rows = agentDetailRows(agent, this.theme, inner);
        return [
          ...box("Agent detail", rows, inner, this.theme),
          this.theme.fg("muted", clip("esc back", width)),
        ];
      }
    }
    return renderUltracodePanes(this.record, this.theme, width, {
      interactive: true,
      selectedPhase: this.phaseIdx,
      selectedAgent: this.focusedPane === "agents" ? this.agentIdx : undefined,
      focusedPane: this.focusedPane,
      agentWindow: AGENT_WINDOW,
    });
  }

  /** Stop the refresh ticker. */
  dispose(): void {
    clearInterval(this.timer);
  }
}

/**
 * Top-level overlay view: routes input and rendering between the run picker
 * and the UltracodeView for a chosen run. Returned from
 * `createUltracodeBrowser` for `ctx.ui.custom`.
 */
export class UltracodeBrowser implements ExtensionRows {
  private mode: "picker" | "view" = "picker";
  private runs: UltracodeRunRecord[] = [];
  private selectedIndex = 0;
  private view?: UltracodeView;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly cwd: string,
    private readonly ui: ExtensionUiHost,
    private readonly theme: ExtensionTheme,
    private readonly done: () => void,
  ) {
    this.runs = mergeRuns(cwd);
    this.timer = setInterval(() => this.ui.requestRender(), REFRESH_MS);
    this.timer.unref?.();
    if (this.runs.length === 1) this.openView(this.runs[0]!.runId, true);
  }

  /** Refresh the merged run set, restoring a selection if possible. */
  private refreshRuns = (selectValue?: string): void => {
    this.runs = mergeRuns(this.cwd);
    if (selectValue !== undefined) {
      const idx = this.runs.findIndex((r) => r.runId === selectValue);
      if (idx >= 0) this.selectedIndex = idx;
    }
    this.selectedIndex = clamp(this.selectedIndex, 0, Math.max(0, this.runs.length - 1));
  };

  /** Open the two-pane view for a run, preferring its live record reference. */
  private openView = (runId: string, direct: boolean): void => {
    const record = getActiveRun(runId) ?? this.runs.find((r) => r.runId === runId);
    if (!record) return;
    this.view?.dispose();
    this.view = new UltracodeView(
      record,
      this.theme,
      this.ui,
      direct ? () => this.done() : () => this.backToPicker(runId),
    );
    this.mode = "view";
    this.ui.requestRender();
  };

  /** Return from the view to the run picker, refreshing the run list. */
  private backToPicker = (selectValue: string): void => {
    this.view?.dispose();
    this.view = undefined;
    this.mode = "picker";
    this.refreshRuns(selectValue);
    this.ui.requestRender();
  };

  handleInput(data: string): void {
    if (this.mode === "view" && this.view) {
      this.view.handleInput(data);
      return;
    }
    const key = keyName(data)?.toLowerCase();
    if (key === "up" || key === "k") {
      this.selectedIndex = clamp(this.selectedIndex - 1, 0, Math.max(0, this.runs.length - 1));
      this.ui.requestRender();
      return;
    }
    if (key === "down" || key === "j") {
      this.selectedIndex = clamp(this.selectedIndex + 1, 0, Math.max(0, this.runs.length - 1));
      this.ui.requestRender();
      return;
    }
    if (key === "r") {
      this.refreshRuns(this.runs[this.selectedIndex]?.runId);
      this.ui.requestRender();
      return;
    }
    if (key === "escape") {
      this.done();
      return;
    }
    if (key === "enter") {
      const rec = this.runs[this.selectedIndex];
      if (rec) this.openView(rec.runId, false);
    }
  }

  render(width: number): string[] {
    const inner = Math.max(1, width);
    if (this.mode === "view" && this.view) return this.view.render(width);

    const borderRow = this.theme.fg("border", "─".repeat(inner));
    const lines: string[] = [];
    lines.push(this.theme.bold(clip("Ultracode runs", inner)));
    lines.push(borderRow);
    if (!this.runs.length) {
      lines.push(this.theme.fg("muted", clip("No ultracode runs yet", inner)));
    } else {
      const start = clamp(
        this.selectedIndex - Math.floor(MAX_VISIBLE_ROWS / 2),
        0,
        Math.max(0, this.runs.length - MAX_VISIBLE_ROWS),
      );
      const end = Math.min(this.runs.length, start + MAX_VISIBLE_ROWS);
      for (let i = start; i < end; i++) {
        const rec = this.runs[i]!;
        const selected = i === this.selectedIndex;
        const label = clip(rowLabel(rec, this.theme), Math.max(0, inner - 2));
        lines.push(selected ? `${this.theme.fg("accent", "❯ ")}${label}` : `  ${label}`);
        if (selected && rec.summary) {
          lines.push(this.theme.fg("dim", clip(`  ${rec.summary}`, inner)));
        }
      }
    }
    lines.push(borderRow);
    lines.push(
      this.theme.fg("muted", clip("↑↓ select · enter open · r reload · esc close", inner)),
    );
    return lines;
  }

  /** Stop tickers (own + active view). */
  dispose(): void {
    clearInterval(this.timer);
    this.view?.dispose();
  }
}

/**
 * Factory consumable by `ctx.ui.custom`: binds a cwd and yields the overlay
 * view constructor expected by the custom() API.
 */
export const createUltracodeBrowser =
  (cwd: string) =>
  (ui: ExtensionUiHost, theme: ExtensionTheme, _keybindings: KeybindingsManager, done: (result: void) => void) =>
    new UltracodeBrowser(cwd, ui, theme, () => done(undefined));
