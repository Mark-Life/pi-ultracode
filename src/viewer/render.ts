/**
 * Non-interactive snapshot surface for a UltracodeRunRecord: turns the live
 * (mutated-in-place) record into the Claude-Code-style two-pane "Phases |
 * Agents" view by delegating to `renderUltracodePanes`. Pure: layout derives
 * from `width` alone, the active phase is auto-followed, and the only mutable
 * state is the spinner frame (kept for cache keying / future glyphs).
 */

import type { Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { UltracodeRunRecord } from "../runtime/types.ts";
import { activePhaseIndex, renderUltracodePanes } from "./panes.ts";

const DEFAULT_AGENT_WINDOW = 12;

/** Legacy options retained so existing call sites keep compiling unchanged. */
type RenderOpts = {
  tail?: number;
  spinnerFrame?: number;
  maxAgentsPerPhase?: number;
  agentWindow?: number;
};

/**
 * Render the whole run record to themed, width-clipped lines (non-interactive
 * snapshot). Thin delegate to `renderUltracodePanes`; the legacy `maxAgentsPerPhase`
 * maps onto `agentWindow`, `spinnerFrame` onto the spinner, and `tail` is dropped
 * (the two-pane layout has no log tail).
 */
export const renderRunLines = (
  record: UltracodeRunRecord,
  theme: Theme,
  width: number,
  opts?: RenderOpts,
): string[] =>
  renderUltracodePanes(record, theme, width, {
    interactive: false,
    selectedPhase: activePhaseIndex(record),
    agentWindow: opts?.agentWindow ?? opts?.maxAgentsPerPhase ?? DEFAULT_AGENT_WINDOW,
  });

/**
 * Component wrapper over `renderRunLines`, holding a mutable record ref so
 * re-paints show live progress. Auto-follows the active phase; no keyboard
 * state. Used where a Component (tool renderResult, below-editor widget) is
 * required instead of `string[]`. The line cache is keyed by width + frame.
 */
export class RunTreeComponent implements Component {
  private record: UltracodeRunRecord;
  private readonly theme: Theme;
  private readonly opts: RenderOpts;
  private frame = 0;
  private cache?: { width: number; frame: number; lines: string[] };

  constructor(record: UltracodeRunRecord, theme: Theme, opts?: RenderOpts) {
    this.record = record;
    this.theme = theme;
    this.opts = opts ?? {};
  }

  /** Swap the record reference and drop the line cache. */
  setRecord(record: UltracodeRunRecord): void {
    this.record = record;
    this.cache = undefined;
  }

  /** Advance the spinner frame and drop the line cache. */
  setSpinnerFrame(frame: number): void {
    this.frame = frame;
    this.cache = undefined;
  }

  render(width: number): string[] {
    if (this.cache && this.cache.width === width && this.cache.frame === this.frame) {
      return this.cache.lines;
    }
    const lines = renderRunLines(this.record, this.theme, width, {
      ...this.opts,
      spinnerFrame: this.frame,
    });
    this.cache = { width, frame: this.frame, lines };
    return lines;
  }

  invalidate(): void {
    this.cache = undefined;
  }
}
