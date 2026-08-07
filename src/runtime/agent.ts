/**
 * agent() implementation: spawn an isolated child `pi` process, stream-parse
 * its JSON event log, aggregate usage, and return the final answer.
 *
 * The child runs `pi --mode json -p --no-session`, mirroring the bundled
 * subagent example. With a schema, the child is instructed to emit JSON only,
 * which we parse + validate (one corrective retry on failure).
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type ValidationResult, validate } from "./validate.ts";
import { type AgentOptions, type AgentUsage, emptyUsage, type JsonSchema } from "./types.ts";

/** Live progress signalled while a child runs. */
export type AgentProgressPatch = {
  state?: "running" | "done" | "failed";
  model?: string;
  tokens?: number;
  cost?: number;
  toolCalls?: number;
  lastToolName?: string;
};

export type AgentRunResult = {
  /** Final assistant text. */
  text: string;
  /** Parsed+validated object when a schema was supplied, else the text. */
  value: unknown;
  usage: AgentUsage;
  toolCalls: number;
  model?: string;
  stopReason?: string;
};

type Message = {
  role: string;
  content?: Array<{ type: string; text?: string; name?: string }>;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: { total?: number };
  };
  model?: string;
  stopReason?: string;
  errorMessage?: string;
};

/** Resolve how to re-invoke pi (works for global install, bun binary, or node). */
const getPiInvocation = (args: string[]): { command: string; args: string[] } => {
  const override = process.env.PI_ULTRACODE_BIN;
  if (override) return { command: override, args };
  const current = process.argv[1];
  const isBunVirtual = current?.startsWith("/$bunfs/root/");
  if (current && !isBunVirtual && fs.existsSync(current)) {
    return { command: process.execPath, args: [current, ...args] };
  }
  const execName = path.basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(execName)) return { command: process.execPath, args };
  return { command: "pi", args };
};

/** Locate a named agent's system prompt (`<dir>/agents/<name>.md`). */
const loadNamedAgent = (cwd: string, name: string): string | undefined => {
  const candidates = [
    path.join(cwd, ".pi", "agents", `${name}.md`),
    path.join(os.homedir(), ".pi", "agent", "agents", `${name}.md`),
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
    } catch {
      /* ignore */
    }
  }
  return undefined;
};

const finalAssistantText = (messages: Message[]): string => {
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

const buildArgs = (options: AgentOptions, defaultCwd: string): string[] => {
  const args = ["--mode", "json", "-p", "--no-session"];
  if (options.model) args.push("--model", options.model);
  if (options.effort) args.push("--thinking", options.effort);
  const tools = normalizeTools(options.tools);
  if (tools) {
    if (tools.length === 0) args.push("--no-tools");
    else args.push("--tools", tools.join(","));
  }
  const systemParts: string[] = [];
  if (options.agentType) {
    const named = loadNamedAgent(options.cwd ?? defaultCwd, options.agentType);
    if (named) systemParts.push(named);
  }
  if (options.system) systemParts.push(options.system);
  if (systemParts.length > 0) args.push("--append-system-prompt", systemParts.join("\n\n"));
  return args;
};

const schemaInstruction = (schema: JsonSchema): string =>
  [
    "\n\n---",
    "Respond with ONLY a single JSON value matching this JSON Schema.",
    "No prose, no explanation, no markdown code fences.",
    `JSON Schema:\n${JSON.stringify(schema)}`,
  ].join("\n");

/** Spawn one child agent and resolve when it exits. */
const spawnOnce = (
  prompt: string,
  options: AgentOptions,
  defaultCwd: string,
  signal: AbortSignal | undefined,
  onProgress: ((patch: AgentProgressPatch) => void) | undefined,
): Promise<{ messages: Message[]; usage: AgentUsage; toolCalls: number; exitCode: number; stderr: string }> =>
  new Promise((resolve) => {
    const args = buildArgs(options, defaultCwd);
    args.push(prompt);
    const invocation = getPiInvocation(args);
    const usage = emptyUsage();
    const messages: Message[] = [];
    let toolCalls = 0;
    let stderr = "";
    let buffer = "";
    let aborted = false;

    onProgress?.({ state: "running" });

    const proc = spawn(invocation.command, invocation.args, {
      cwd: options.cwd ?? defaultCwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PI_ULTRACODE_CHILD: "1" },
    });

    const handleEvent = (event: { type?: string; message?: Message; messages?: Message[] }): void => {
      if (event.type === "message_end" && event.message) {
        const msg = event.message;
        messages.push(msg);
        if (msg.role === "assistant") {
          usage.turns++;
          const u = msg.usage;
          if (u) {
            usage.input += u.input ?? 0;
            usage.output += u.output ?? 0;
            usage.cacheRead += u.cacheRead ?? 0;
            usage.cacheWrite += u.cacheWrite ?? 0;
            usage.cost += u.cost?.total ?? 0;
            usage.totalTokens = usage.input + usage.output; // additive throughput
          }
          const calls = (msg.content ?? []).filter((p) => p.type === "toolCall");
          toolCalls += calls.length;
          const last = calls[calls.length - 1];
          onProgress?.({
            tokens: usage.totalTokens,
            cost: usage.cost,
            toolCalls,
            model: msg.model,
            lastToolName: last?.name,
          });
        }
      } else if (event.type === "agent_end" && event.messages) {
        // Authoritative final transcript; prefer it for text extraction.
        messages.length = 0;
        messages.push(...event.messages);
      }
    };

    const processLine = (line: string): void => {
      if (!line.trim()) return;
      try {
        handleEvent(JSON.parse(line));
      } catch {
        /* ignore non-JSON noise */
      }
    };

    proc.stdout.on("data", (data) => {
      buffer += data.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) processLine(line);
    });
    proc.stderr.on("data", (data) => {
      stderr += data.toString();
    });
    proc.on("close", (code) => {
      if (buffer.trim()) processLine(buffer);
      if (aborted) resolve({ messages, usage, toolCalls, exitCode: 1, stderr });
      else resolve({ messages, usage, toolCalls, exitCode: code ?? 0, stderr });
    });
    proc.on("error", (err) => {
      stderr += String(err);
      resolve({ messages, usage, toolCalls, exitCode: 1, stderr });
    });

    if (signal) {
      const kill = () => {
        aborted = true;
        proc.kill("SIGTERM");
        setTimeout(() => {
          if (!proc.killed) proc.kill("SIGKILL");
        }, 4000);
      };
      if (signal.aborted) kill();
      else signal.addEventListener("abort", kill, { once: true });
    }
  });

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
): Promise<AgentRunResult> => {
  const basePrompt = options.schema ? `${prompt}${schemaInstruction(options.schema)}` : prompt;

  const attempt = async (fullPrompt: string) => spawnOnce(fullPrompt, options, defaultCwd, signal, onProgress);

  const total = emptyUsage();
  let totalToolCalls = 0;
  const mergeRun = (r: Awaited<ReturnType<typeof attempt>>): void => {
    total.input += r.usage.input;
    total.output += r.usage.output;
    total.cacheRead += r.usage.cacheRead;
    total.cacheWrite += r.usage.cacheWrite;
    total.cost += r.usage.cost;
    total.turns += r.usage.turns;
    total.totalTokens = total.input + total.output;
    totalToolCalls += r.toolCalls;
  };

  let run = await attempt(basePrompt);
  mergeRun(run);
  const fail = (reason: string): never => {
    onProgress?.({ state: "failed" });
    throw new Error(`agent failed: ${reason}${run.stderr ? `\n${run.stderr.slice(0, 500)}` : ""}`);
  };

  if (run.exitCode !== 0) fail(`exit ${run.exitCode}`);

  const lastAssistant = [...run.messages].reverse().find((m) => m.role === "assistant");
  if (lastAssistant?.stopReason === "error" || lastAssistant?.errorMessage) {
    fail(lastAssistant.errorMessage ?? "model error");
  }

  let text = finalAssistantText(run.messages);

  const finish = (value: unknown): AgentRunResult => {
    onProgress?.({ state: "done", tokens: total.totalTokens, cost: total.cost, toolCalls: totalToolCalls });
    return {
      text,
      value,
      usage: total,
      toolCalls: totalToolCalls,
      model: lastAssistant?.model,
      stopReason: lastAssistant?.stopReason,
    };
  };

  if (!options.schema) return finish(text);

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
    mergeRun(run);
    if (run.exitCode !== 0) fail(`exit ${run.exitCode} on retry`);
    text = finalAssistantText(run.messages);
    parsed = tryParse();
    if (parsed.error) fail(parsed.error);
  }
  return finish(parsed.value);
};
