/**
 * agent() policy: turn `AgentOptions` into a resolved child spec, run the child
 * through the selected backend, then parse, validate and (once) correct its
 * answer.
 *
 * Transport lives in `./backends/` — this module never knows whether the child
 * was a subprocess or an in-process session.
 *
 * With a schema, the child is instructed to emit JSON only, which we parse +
 * validate (one corrective retry on failure).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { assertSchemaSupported, type ValidationResult, validate } from "./validate.ts";
import { type AgentOptions, type AgentUsage, emptyUsage, type JsonSchema } from "./types.ts";
import { activeBackend, backendFor } from "./backends/index.ts";
import { BackendTransportError } from "./backends/types.ts";
import type {
  AgentProgressPatch,
  BackendName,
  ChildMessage,
  ChildSpec,
  SpawnOutcome,
} from "./backends/types.ts";

export type { AgentProgressPatch } from "./backends/types.ts";

export interface AgentRunResult {
  /** Final assistant text. */
  text: string;
  /** Parsed+validated object when a schema was supplied, else the text. */
  value: unknown;
  usage: AgentUsage;
  toolCalls: number;
  /** How many child processes were spawned (1 = no retry). */
  attempts: number;
  model?: string;
  stopReason?: string;
}

const isDirectory = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Nearest `<dir>/.pi/agents` walking up from `cwd`, as the host discovers them. */
const findProjectAgentsDir = (cwd: string): string | undefined => {
  let dir = path.resolve(cwd);
  for (;;) {
    const candidate = path.join(dir, CONFIG_DIR_NAME, "agents");
    if (isDirectory(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
};

interface NamedAgent {
  systemPrompt: string;
  tools?: string[];
  model?: string;
}

/**
 * Load a named agent's markdown file. Frontmatter is parsed out rather than
 * pasted into the system prompt, and its `tools:`/`model:` keys are honoured.
 * Throws when the name resolves to nothing, naming every path searched.
 */
const loadNamedAgent = (cwd: string, name: string): NamedAgent => {
  const projectDir = findProjectAgentsDir(cwd) ?? path.join(path.resolve(cwd), CONFIG_DIR_NAME, "agents");
  const searched = [
    path.join(projectDir, `${name}.md`),
    path.join(getAgentDir(), "agents", `${name}.md`),
  ];
  for (const file of searched) {
    let content: string;
    try {
      if (!fs.existsSync(file)) continue;
      content = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
    const model = frontmatter.model;
    return {
      systemPrompt: body.trim(),
      tools: normalizeTools(frontmatter.tools as AgentOptions["tools"]),
      model: typeof model === "string" && model ? model : undefined,
    };
  }
  throw new Error(`agentType "${name}" not found; searched: ${searched.join(", ")}`);
};

const finalAssistantText = (messages: ChildMessage[]): string => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "assistant" && msg.content) {
      const text = msg.content
        .filter((p) => p.type === "text" && p.text)
        .map((p) => p.text)
        .join("");
      if (text) return text;
    }
  }
  return "";
};

const extractJson = (text: string): unknown => {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1]! : text;
  const start = candidate.indexOf("{");
  const arrStart = candidate.indexOf("[");
  const begin =
    start === -1 ? arrStart : arrStart === -1 ? start : Math.min(start, arrStart);
  if (begin === -1) throw new Error("no JSON object found in output");
  const open = candidate[begin];
  const close = open === "{" ? "}" : "]";
  const end = candidate.lastIndexOf(close);
  if (end === -1 || end < begin) throw new Error("unterminated JSON in output");
  return JSON.parse(candidate.slice(begin, end + 1));
};

/**
 * Normalize the loosely-typed `tools` option into a concrete decision. Ultracode
 * scripts are plain JS, so callers naturally pass a boolean ("give it tools" /
 * "no tools"), a comma string, or an array — accept them all instead of
 * crashing. Returns `undefined` to inherit the child's default toolset, `[]` to
 * pass `--no-tools`, or a non-empty list for `--tools a,b`.
 */
export const normalizeTools = (tools: AgentOptions["tools"]): string[] | undefined => {
  if (tools === undefined || tools === null || tools === true) return undefined;
  if (tools === false) return [];
  if (typeof tools === "string") {
    return tools.split(",").map((t) => t.trim()).filter(Boolean);
  }
  if (Array.isArray(tools)) return tools.map(String).map((t) => t.trim()).filter(Boolean);
  return undefined;
};

/** Resolve options (including any named agent) into a concrete child spec. */
const buildSpec = (options: AgentOptions, defaultCwd: string): ChildSpec => {
  const cwd = options.cwd ?? defaultCwd;
  const named = options.agentType ? loadNamedAgent(cwd, options.agentType) : undefined;
  const systemParts = [named?.systemPrompt, options.system].filter(
    (part): part is string => typeof part === "string" && part.trim().length > 0,
  );
  return {
    cwd,
    model: options.model ?? named?.model,
    thinking: options.effort,
    tools: normalizeTools(options.tools) ?? named?.tools,
    system: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
  };
};

const schemaInstruction = (schema: JsonSchema): string =>
  [
    "\n\n---",
    "Respond with ONLY a single JSON value matching this JSON Schema.",
    "No prose, no explanation, no markdown code fences.",
    `JSON Schema:\n${JSON.stringify(schema)}`,
  ].join("\n");

/**
 * Run a child agent for `prompt`. With `options.schema`, returns the parsed +
 * validated object (one corrective retry on parse/validation failure);
 * otherwise returns the final assistant text. Throws on hard failure.
 */
export const runAgent = async (
  prompt: string,
  options: AgentOptions,
  defaultCwd: string,
  signal: AbortSignal | undefined,
  onProgress?: (patch: AgentProgressPatch) => void,
  backend?: BackendName,
): Promise<AgentRunResult> => {
  if (!prompt.trim()) throw new Error("agent() requires a non-empty prompt");
  // Before anything is spawned: a schema the validator cannot enforce is an
  // author error, and paying for a child to discover it helps nobody.
  if (options.schema) assertSchemaSupported(options.schema);
  const spec = buildSpec(options, defaultCwd);
  const basePrompt = options.schema ? `${prompt}${schemaInstruction(options.schema)}` : prompt;

  const total = emptyUsage();
  let totalToolCalls = 0;
  let attempts = 0;

  const attempt = async (fullPrompt: string): Promise<SpawnOutcome> => {
    attempts++;
    // The caller's backend wins, so the transport a run records is the one its
    // children used. Without one, whatever the environment says when the child
    // actually runs (see `./backends/index.ts`).
    const transport = backend ? backendFor(backend) : activeBackend();
    const outcome = await transport.runChild({
      prompt: fullPrompt,
      spec,
      attempt: attempts,
      signal,
      onProgress,
    });
    total.input += outcome.usage.input;
    total.output += outcome.usage.output;
    total.cacheRead += outcome.usage.cacheRead;
    total.cacheWrite += outcome.usage.cacheWrite;
    total.cost += outcome.usage.cost;
    total.turns += outcome.usage.turns;
    total.totalTokens += outcome.usage.totalTokens;
    totalToolCalls += outcome.toolCalls;
    return outcome;
  };

  let run = await attempt(basePrompt);
  const fail = (reason: string, transportFailure = false): never => {
    onProgress?.({ state: "failed" });
    const message = `agent failed: ${reason}${run.stderr ? `\n${run.stderr.slice(0, 500)}` : ""}`;
    // A transport failure carries no verdict on the child, and the run needs to
    // tell the two apart before it journals anything.
    throw transportFailure ? new BackendTransportError(message) : new Error(message);
  };

  if (run.exitCode !== 0) fail(`exit ${run.exitCode}`, run.transportFailure);

  const lastAssistant = [...run.messages].reverse().find((m) => m.role === "assistant");
  if (lastAssistant?.stopReason === "error" || lastAssistant?.errorMessage) {
    fail(lastAssistant.errorMessage ?? "model error");
  }

  let text = finalAssistantText(run.messages);

  const finish = (value: unknown): AgentRunResult => {
    onProgress?.({
      state: "done",
      tokens: total.totalTokens,
      cost: total.cost,
      toolCalls: totalToolCalls,
      attempt: attempts,
    });
    return {
      text,
      value,
      usage: total,
      toolCalls: totalToolCalls,
      attempts,
      model: lastAssistant?.model,
      stopReason: lastAssistant?.stopReason,
    };
  };

  if (!options.schema) {
    if (!text.trim()) fail("child produced no output");
    return finish(text);
  }

  const tryParse = (): { value?: unknown; error?: string } => {
    try {
      const value = extractJson(text);
      const result: ValidationResult = validate(value, options.schema!);
      if (result.ok) return { value };
      return { error: `schema validation failed: ${result.errors.slice(0, 8).join("; ")}` };
    } catch (e) {
      return { error: `JSON parse failed: ${(e as Error).message}` };
    }
  };

  let parsed = tryParse();
  if (parsed.error) {
    const retryPrompt = `${basePrompt}\n\n---\nYour previous reply could not be used (${parsed.error}). Reply again with ONLY valid JSON matching the schema.`;
    run = await attempt(retryPrompt);
    if (run.exitCode !== 0) fail(`exit ${run.exitCode} on retry`, run.transportFailure);
    text = finalAssistantText(run.messages);
    parsed = tryParse();
    if (parsed.error) fail(parsed.error);
  }
  return finish(parsed.value);
};
