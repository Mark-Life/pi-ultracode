/**
 * Pure box / two-pane / header layout primitives for the ultracode viewer.
 * Every helper is ANSI-safe: widths are measured with `visibleWidth` and
 * clipping uses `truncate`, so styled (themed) strings keep their exact
 * column footprint and never overflow the requested width.
 */

import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";

/** Theme color key accepted by `theme.fg` / `theme.bg`. */
type ThemeColor = string;

/** Clamp a number into the inclusive [lo, hi] range. */
const clamp = (v: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, v));

/** Clip a string to an exact visible width with an ellipsis when truncated. */
const clipEllipsis = (s: string, width: number): string =>
  visibleWidth(s) > width ? truncate(s, Math.max(0, width), "…") : s;

/**
 * Pad (or truncate) a string to an EXACT visible width. `align: "right"` pushes
 * the content to the right edge; the default left-aligns it.
 */
export const padTo = (
  s: string,
  width: number,
  align: "left" | "right" = "left",
): string => {
  if (width <= 0) return "";
  const w = visibleWidth(s);
  if (w > width) return truncate(s, width);
  const pad = " ".repeat(width - w);
  return align === "right" ? pad + s : s + pad;
};

/**
 * Lay a left and right fragment on one line of exactly `width` columns: the
 * right fragment is kept intact (right-aligned), the left is truncated as
 * needed, and at least `gap` spaces separate them.
 */
export const splitRow = (
  left: string,
  right: string,
  width: number,
  gap = 1,
): string => {
  if (width <= 0) return "";
  const rw = visibleWidth(right);
  if (rw >= width) return truncate(right, width);
  const leftMax = width - rw - gap;
  if (leftMax <= 0) return padTo(right, width, "right");
  const leftClipped =
    visibleWidth(left) > leftMax ? truncate(left, leftMax) : left;
  const filler = " ".repeat(width - visibleWidth(leftClipped) - rw);
  return leftClipped + filler + right;
};

/**
 * Draw a titled box whose content rows are each padded to `innerWidth`. The
 * title is embedded in the top border ("┌─ title ─…─┐"). Every returned line
 * has `visibleWidth === innerWidth + 4`.
 */
export const box = (
  title: string,
  contentRows: string[],
  innerWidth: number,
  theme: ExtensionTheme,
  opts?: { titleColor?: ThemeColor; borderColor?: ThemeColor },
): string[] => {
  const bc = opts?.borderColor ?? "borderMuted";
  const tc = opts?.titleColor ?? "accent";
  const t = clipEllipsis(title, Math.max(0, innerWidth - 2));
  const dashes = Math.max(1, innerWidth - 1 - visibleWidth(t));
  const top =
    theme.fg(bc, "┌─ ") +
    theme.fg(tc, t) +
    theme.fg(bc, " " + "─".repeat(dashes) + "┐");
  const bottom = theme.fg(bc, "└" + "─".repeat(innerWidth + 2) + "┘");
  const bar = theme.fg(bc, "│");
  const body = contentRows.map(
    (row) => bar + " " + padTo(row, innerWidth) + " " + bar,
  );
  return [top, ...body, bottom];
};

/**
 * Compose two titled boxes side by side, separated by `gap` spaces. Both boxes
 * are forced to equal height (the shorter side is padded with blank rows before
 * boxing). The total composed line width never exceeds `width`.
 */
export const twoPane = (
  left: { title: string; rows: string[] },
  right: { title: string; rows: string[] },
  width: number,
  theme: ExtensionTheme,
  opts?: { leftWidth?: number; gap?: number },
): string[] => {
  const gap = opts?.gap ?? 1;
  const leftWidth = opts?.leftWidth ?? clamp(Math.round(width * 0.38), 28, 44);
  const rightWidth = width - leftWidth - gap;
  const height = Math.max(left.rows.length, right.rows.length);
  const pad = (rows: string[]): string[] => {
    const out = [...rows];
    while (out.length < height) out.push("");
    return out;
  };
  const lbox = box(left.title, pad(left.rows), leftWidth - 4, theme);
  const rbox = box(right.title, pad(right.rows), rightWidth - 4, theme);
  const gapStr = " ".repeat(gap);
  return lbox.map((l, i) => l + gapStr + (rbox[i] ?? padTo("", rightWidth)));
};

/** Format the two-line viewer header per the design. */
export const headerLines = (
  name: string,
  description: string,
  rightMeta: string,
  theme: ExtensionTheme,
  width: number,
): string[] => {
  const line1 = splitRow(
    theme.fg("accent", theme.bold(name)),
    theme.fg("muted", rightMeta),
    width,
    2,
  );
  const line2 = theme.fg("muted", clipEllipsis(description, width));
  return [line1, line2];
};

/** Format a millisecond duration as "2h15m" / "18m45s" / "42s". */
export const fmtElapsed = (ms: number): string => {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m${String(s).padStart(2, "0")}s`;
  return `${s}s`;
};
