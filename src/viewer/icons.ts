/**
 * State→glyph mapping for the redesigned two-pane ultracode viewer. Glyphs are
 * colored through the passed Theme so they respect the active palette and
 * tolerate a stub theme (whose methods return text unchanged) in headless
 * smoke tests.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { AgentProgress, UltracodeRunRecord } from "../runtime/types.ts";

/** Braille spinner frames, kept for the run-status glyph in list rows. */
export const SPINNER_FRAMES: string[] = [
  "⠋",
  "⠙",
  "⠹",
  "⠸",
  "⠼",
  "⠴",
  "⠦",
  "⠧",
  "⠇",
  "⠏",
];

/** Pick the current spinner glyph for a frame counter, wrapping by length. */
const spinner = (frame: number): string =>
  SPINNER_FRAMES[
    ((frame % SPINNER_FRAMES.length) + SPINNER_FRAMES.length) % SPINNER_FRAMES.length
  ]!;

/** Per-row styling hints; a bare number is accepted as a legacy spinner frame. */
type IconOpts = number | { selected?: boolean; active?: boolean; spinnerFrame?: number };

/** Normalize the overloaded icon options into a plain object. */
const normOpts = (
  opts?: IconOpts,
): { selected?: boolean; active?: boolean; spinnerFrame?: number } =>
  typeof opts === "number" ? { spinnerFrame: opts } : (opts ?? {});

/**
 * Glyph for a single agent's lifecycle state, themed by color. Running renders
 * a solid dot, accented when the row is selected or the active/most-recent
 * running agent, otherwise muted.
 */
export const agentStateIcon = (
  state: AgentProgress["state"],
  theme: Theme,
  opts?: IconOpts,
): string => {
  const { selected, active } = normOpts(opts);
  switch (state) {
    case "queued":
      return theme.fg("dim", "○");
    case "running":
      return theme.fg(selected || active ? "accent" : "muted", "●");
    case "done":
      return theme.fg("success", "✓");
    case "failed":
      return theme.fg("error", "✗");
  }
};

/**
 * Glyph for a phase row: a success check when every agent in the phase is done,
 * otherwise the 1-based phase position number (dim unless the row is selected).
 */
export const phaseMark = (
  positionNumber: number,
  allDone: boolean,
  theme: Theme,
  selected: boolean,
): string =>
  allDone
    ? theme.fg("success", "✓")
    : theme.fg(selected ? "accent" : "dim", String(positionNumber));

/** Glyph for the overall run status, themed by color (run-list rows). */
export const runStatusIcon = (
  status: UltracodeRunRecord["status"],
  theme: Theme,
  spinnerFrame = 0,
): string => {
  switch (status) {
    case "running":
      return theme.fg("accent", spinner(spinnerFrame));
    case "completed":
      return theme.fg("success", "✓");
    case "failed":
    case "aborted":
      return theme.fg("error", "✗");
    default:
      // Unknown status (older/corrupt run.json): visible, never mistaken for success.
      return theme.fg("warning", "?");
  }
};
