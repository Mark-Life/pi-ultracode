/**
 * The master renderer shared by every ultracode surface: turns a live
 * (mutated-in-place) UltracodeRunRecord into the Claude-Code-style two-pane
 * "Phases | Agents" view, with a single-column fallback for narrow widths.
 * Pure: layout is derived from `width` alone (render() has no height), the
 * agent list is windowed to a fixed row budget, and all styling flows through
 * the passed Theme (tolerating a stub theme in headless tests).
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type {
  AgentProgress,
  PhaseProgress,
  UltracodeRunRecord,
} from "../runtime/types.ts";
import { box, fmtElapsed, headerLines, padTo, splitRow, twoPane } from "./layout.ts";
import { agentStateIcon, phaseMark } from "./icons.ts";

const AGENT_WINDOW = 16;
const PHASE_WINDOW = 12;
const LABEL_CAP = 18;
const MODEL_CAP = 22;
const MIN_METRIC = 8;
const FALLBACK_WIDTH = 72;
const MIN_RIGHT_INNER = 24;

/** Options accepted by the pane renderer. */
type PaneOpts = {
  selectedPhase?: number;
  selectedAgent?: number;
  focusedPane?: "phases" | "agents";
  interactive?: boolean;
  /** Show the cancel key in the footer hint (run is still stoppable). */
  cancellable?: boolean;
  agentWindow?: number;
  phaseWindow?: number;
};

/** Clamp a number into the inclusive [lo, hi] range. */
const clamp = (v: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, v));

/** Type guard for phase entries in the progress timeline. */
const isPhase = (e: PhaseProgress | AgentProgress): e is PhaseProgress =>
  e.type === "ultracode_phase";

/** Type guard for agent entries in the progress timeline. */
const isAgent = (e: PhaseProgress | AgentProgress): e is AgentProgress =>
  e.type === "ultracode_agent";

/** Ordered list of phase entries. */
const phasesOf = (record: UltracodeRunRecord): PhaseProgress[] =>
  record.progress.filter(isPhase);

/** Ordered list of agent entries. */
const agentsOf = (record: UltracodeRunRecord): AgentProgress[] =>
  record.progress.filter(isAgent);

/** Agents whose terminal state counts as "done" for progress fractions. */
const isFinished = (a: AgentProgress): boolean =>
  a.state === "done" || a.state === "failed";

/** Compact token formatter: 1234 -> "1.2k", 2_000_000 -> "2.0M". */
const fmtTokens = (n: number): string => {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
};

/** Clip one line to width, ANSI-safe, skipping work when it already fits. */
const clip = (line: string, width: number): string =>
  visibleWidth(line) > width ? truncateToWidth(line, Math.max(0, width)) : line;

/**
 * Position (in the ordered phase list) of the phase to auto-follow: the phase
 * holding the most-recent running agent; else the last phase with a non-queued
 * agent; else the last phase; else 0.
 */
export const activePhaseIndex = (record: UltracodeRunRecord): number => {
  const phases = phasesOf(record);
  if (phases.length === 0) return 0;
  const agents = agentsOf(record);
  const running = agents.filter((a) => a.state === "running");
  if (running.length > 0) {
    const latest = running.reduce((a, b) =>
      (b.startedAt ?? b.queuedAt) >= (a.startedAt ?? a.queuedAt) ? b : a,
    );
    const pos = phases.findIndex((p) => p.index === latest.phaseIndex);
    if (pos >= 0) return pos;
  }
  for (let i = phases.length - 1; i >= 0; i--) {
    const p = phases[i]!;
    if (agents.some((a) => a.phaseIndex === p.index && a.state !== "queued")) return i;
  }
  return phases.length - 1;
};

/** Wall-clock duration of an agent (finished -> durationMs, else live). */
const agentDurationMs = (a: AgentProgress): number =>
  a.durationMs ?? (a.startedAt ? Date.now() - a.startedAt : 0);

/**
 * Candidate metric strings for an agent, from fullest to minimal; the renderer
 * picks the widest that fits the available column budget.
 */
const metricVariants = (a: AgentProgress): string[] => {
  if (a.state === "queued") return ["queued"];
  const hasTokens = (a.tokens ?? 0) > 0;
  if (a.state === "running" && !hasTokens) {
    const since = Date.now() - (a.startedAt ?? a.queuedAt);
    return [`idle ${fmtElapsed(since)}`, "idle"];
  }
  const tok = fmtTokens(a.tokens ?? 0);
  const tools = a.toolCalls ?? 0;
  const dur = fmtElapsed(agentDurationMs(a));
  return [`${tok} tok · ${tools} tools · ${dur}`, `${tok} tok · ${tools} tools`, `${tok} tok`];
};

/** Whether a metric should render dim (queued / idle) rather than muted. */
const isDimMetric = (a: AgentProgress): boolean =>
  a.state === "queued" || (a.state === "running" && (a.tokens ?? 0) === 0);

/** Index of the active/most-recent running agent within a list, or -1. */
const runningAnchor = (agents: AgentProgress[]): number => {
  let best = -1;
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i]!;
    if (a.state !== "running") continue;
    if (best < 0) best = i;
    else {
      const cur = agents[best]!;
      if ((a.startedAt ?? a.queuedAt) >= (cur.startedAt ?? cur.queuedAt)) best = i;
    }
  }
  return best;
};

/** Build one phase row sized to `innerWidth`. */
const phaseRow = (
  phase: PhaseProgress,
  position: number,
  agents: AgentProgress[],
  selected: boolean,
  theme: Theme,
  innerWidth: number,
): string => {
  const own = agents.filter((a) => a.phaseIndex === phase.index);
  const done = own.filter(isFinished).length;
  const allDone = own.length > 0 && done === own.length;
  const counts = `${done}/${own.length}`;
  const prefix = selected ? theme.fg("accent", "❯") : " ";
  const mark = phaseMark(position + 1, allDone, theme, selected);
  const budget = Math.max(0, innerWidth - 4 - visibleWidth(counts));
  const title =
    visibleWidth(phase.title) > budget
      ? truncateToWidth(phase.title, budget, "…")
      : phase.title;
  const left = `${prefix}${mark} ${theme.fg(selected ? "accent" : "text", title)}`;
  const right = theme.fg(selected ? "accent" : "muted", counts);
  return splitRow(left, right, innerWidth, 1);
};

/** Build one agent row sized to `innerWidth`. */
const agentRow = (
  a: AgentProgress,
  selected: boolean,
  active: boolean,
  labelCol: number,
  modelCol: number,
  theme: Theme,
  innerWidth: number,
): string => {
  const prefix = selected ? theme.fg("accent", "❯") : " ";
  const icon = agentStateIcon(a.state, theme, { selected, active });
  const labelCell = theme.fg(selected ? "accent" : "text", padTo(a.label, labelCol));
  const modelCell =
    modelCol > 0
      ? "   " + theme.fg(selected ? "accent" : "dim", padTo(a.model ?? "", modelCol))
      : "";
  const left = `${prefix}${icon} ${labelCell}${modelCell}`;
  const avail = Math.max(0, innerWidth - visibleWidth(left) - 1);
  const metric = metricVariants(a).find((v) => visibleWidth(v) <= avail) ?? "";
  const right = theme.fg(selected ? "accent" : isDimMetric(a) ? "dim" : "muted", metric);
  return splitRow(left, right, innerWidth, 1);
};

/** Window a list to keep `selected` visible, reserving a "…+K more" row. */
const windowRows = <T>(
  items: T[],
  selected: number,
  max: number,
): { slice: T[]; start: number; more: number } => {
  if (items.length <= max) return { slice: items, start: 0, more: 0 };
  const contentMax = Math.max(1, max - 1);
  const start = clamp(
    selected - Math.floor(contentMax / 2),
    0,
    items.length - contentMax,
  );
  const slice = items.slice(start, start + contentMax);
  return { slice, start, more: items.length - slice.length };
};

/** Build the windowed phase-pane rows. */
const buildPhaseRows = (
  phases: PhaseProgress[],
  agents: AgentProgress[],
  selectedPhase: number,
  theme: Theme,
  innerWidth: number,
  window: number,
): string[] => {
  const { slice, start, more } = windowRows(phases, selectedPhase, window);
  const rows = slice.map((p, k) =>
    phaseRow(p, start + k, agents, start + k === selectedPhase, theme, innerWidth),
  );
  if (more > 0) rows.push(theme.fg("dim", `…+${more} more`));
  return rows;
};

/** Build the windowed agent-pane rows for the selected phase. */
const buildAgentRows = (
  agents: AgentProgress[],
  selectedAgent: number,
  theme: Theme,
  innerWidth: number,
  window: number,
): string[] => {
  const anchor = runningAnchor(agents);
  const labelCol = agents.length
    ? clamp(Math.max(...agents.map((a) => visibleWidth(a.label))), 6, LABEL_CAP)
    : 6;
  const widestModel = agents.length
    ? Math.max(...agents.map((a) => visibleWidth(a.model ?? "")))
    : 0;
  const desiredModel = Math.min(MODEL_CAP, widestModel);
  const fits = 2 + labelCol + 3 + desiredModel + 1 + MIN_METRIC <= innerWidth;
  const modelCol = fits ? desiredModel : 0;
  const { slice, start, more } = windowRows(agents, selectedAgent, window);
  const rows = slice.map((a, k) =>
    agentRow(
      a,
      start + k === selectedAgent,
      start + k === anchor,
      labelCol,
      modelCol,
      theme,
      innerWidth,
    ),
  );
  if (more > 0) rows.push(theme.fg("dim", `…+${more} more`));
  return rows;
};

/** Narrow-width fallback: a clean single-column phase/agent list. */
const singleColumn = (
  record: UltracodeRunRecord,
  theme: Theme,
  width: number,
  selectedPhase: number,
  window: number,
): string[] => {
  const phases = phasesOf(record);
  const agents = agentsOf(record);
  const lines: string[] = [];
  phases.forEach((p, i) => {
    const own = agents.filter((a) => a.phaseIndex === p.index);
    const done = own.filter(isFinished).length;
    const allDone = own.length > 0 && done === own.length;
    const mark = phaseMark(i + 1, allDone, theme, i === selectedPhase);
    const head =
      `${mark} ${theme.fg(i === selectedPhase ? "accent" : "text", p.title)}` +
      `  ${theme.fg("muted", `${done}/${own.length}`)}`;
    lines.push(clip(head, width));
    const anchor = runningAnchor(own);
    const { slice, more } = windowRows(own, 0, window);
    slice.forEach((a, k) => {
      const icon = agentStateIcon(a.state, theme, { active: k === anchor });
      const metric = metricVariants(a)[0] ?? "";
      lines.push(
        clip(
          `  ${icon} ${theme.fg("text", a.label)}  ${theme.fg("muted", metric)}`,
          width,
        ),
      );
    });
    if (more > 0) lines.push(clip(`  ${theme.fg("dim", `…+${more} more`)}`, width));
  });
  return lines;
};

/**
 * Render the full two-pane ultracode view (header + Phases/Agents boxes, plus an
 * optional footer hint when interactive). Falls back to a single-column list
 * when the width is too small to align two boxes.
 */
export const renderUltracodePanes = (
  record: UltracodeRunRecord,
  theme: Theme,
  width: number,
  opts?: PaneOpts,
): string[] => {
  const phases = phasesOf(record);
  const agents = agentsOf(record);
  const selectedPhase = clamp(
    opts?.selectedPhase ?? activePhaseIndex(record),
    0,
    Math.max(0, phases.length - 1),
  );
  const agentWindow = opts?.agentWindow ?? AGENT_WINDOW;
  const phaseWindow = opts?.phaseWindow ?? PHASE_WINDOW;

  const agentsDone = agents.filter(isFinished).length;
  const elapsed = fmtElapsed(record.durationMs ?? Date.now() - record.startTime);
  const rightMeta = `${agentsDone}/${record.agentCount} agents · ${elapsed}`;
  const header = headerLines(record.ultracodeName, record.summary ?? "", rightMeta, theme, width);

  const footer: string[] = [];
  if (opts?.interactive) {
    const nav =
      opts.focusedPane === "agents"
        ? "↑↓ agent · ← phases · enter detail"
        : "↑↓ phase · → agents · enter detail";
    const text = `${nav}${opts.cancellable ? " · c cancel" : ""} · esc close`;
    footer.push(theme.fg("muted", clip(text, width)));
  }

  const leftWidth = clamp(Math.round(width * 0.38), 28, 44);
  const rightInner = width - leftWidth - 1 - 4;
  if (width < FALLBACK_WIDTH || rightInner < MIN_RIGHT_INNER) {
    return [...header, ...singleColumn(record, theme, width, selectedPhase, agentWindow), ...footer];
  }

  const selPhaseObj = phases[selectedPhase];
  const phaseAgents = selPhaseObj
    ? agents.filter((a) => a.phaseIndex === selPhaseObj.index)
    : [];
  const selectedAgent = clamp(opts?.selectedAgent ?? 0, 0, Math.max(0, phaseAgents.length - 1));

  const phaseRows = buildPhaseRows(phases, agents, selectedPhase, theme, leftWidth - 4, phaseWindow);
  const agentRows = buildAgentRows(phaseAgents, selectedAgent, theme, rightInner, agentWindow);
  const rightTitle = selPhaseObj
    ? `${selPhaseObj.title} · ${phaseAgents.length} agents`
    : "Agents";

  const body =
    phases.length === 0
      ? box("Phases", ["(no phases yet)"], width - 4, theme)
      : twoPane(
          { title: "Phases", rows: phaseRows },
          { title: rightTitle, rows: agentRows },
          width,
          theme,
          { leftWidth, gap: 1 },
        );

  return [...header, ...body, ...footer];
};
