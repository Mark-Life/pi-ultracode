/**
 * Ultracode script loader / sandbox.
 *
 * An ultracode is an ES-module-flavored script that declares `export const meta`
 * and uses top-level `await` + `return` with injected globals (agent, parallel,
 * phase, log, args). We extract meta, then run the body inside an AsyncFunction
 * with only those globals bound.
 *
 * Note: this is the pragmatic MVP transform (string-level, not a full AST). The
 * script still runs with the host's privileges — isolation relies on ultracodes
 * pushing all side effects into spawned agents, not on a hard VM boundary.
 */

import type { UltracodeMeta, UltracodeRuntimeApi } from "./types.ts";

/** Scan from `start` (an opening bracket) to its matching close, string-aware. */
const matchBracket = (src: string, start: number): number => {
  const open = src[start]!;
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < src.length; i++) {
    const ch = src[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === open) depth++;
    else if (ch === close && --depth === 0) return i;
  }
  return -1;
};

/** Pull `meta` out of an ultracode script source. Throws if missing/invalid. */
export const extractMeta = (source: string): UltracodeMeta => {
  const m = /export\s+const\s+meta\s*=\s*/.exec(source);
  if (!m) throw new Error("ultracode script must `export const meta = { name, description, ... }`");
  const braceStart = source.indexOf("{", m.index + m[0].length);
  if (braceStart === -1) throw new Error("meta must be an object literal");
  const braceEnd = matchBracket(source, braceStart);
  if (braceEnd === -1) throw new Error("meta object literal is not terminated");
  const literal = source.slice(braceStart, braceEnd + 1);
  let meta: UltracodeMeta;
  try {
    // eslint-disable-next-line no-new-func
    meta = new Function(`return (${literal});`)() as UltracodeMeta;
  } catch (e) {
    throw new Error(`could not evaluate meta literal: ${(e as Error).message}`);
  }
  if (!meta || typeof meta.name !== "string" || typeof meta.description !== "string") {
    throw new Error("meta must include string `name` and `description`");
  }
  return meta;
};

/** Strip ESM `export` keywords so the body runs inside a function. */
const toRunnableBody = (source: string): string =>
  source.replace(/\bexport\s+const\s+meta\b/, "const meta").replace(/^[ \t]*export\s+/gm, "");

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (...a: unknown[]) => Promise<unknown>;

/**
 * Execute an ultracode script body with the runtime globals bound.
 * Returns the script's top-level `return` value.
 */
export const runUltracodeScript = async (
  source: string,
  api: UltracodeRuntimeApi,
): Promise<unknown> => {
  const body = toRunnableBody(source);
  let fn: (...a: unknown[]) => Promise<unknown>;
  try {
    fn = new AsyncFunction("agent", "parallel", "phase", "log", "args", body);
  } catch (e) {
    throw new Error(`ultracode script failed to compile: ${(e as Error).message}`);
  }
  return fn(api.agent, api.parallel, api.phase, api.log, api.args);
};
