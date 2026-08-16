/**
 * agent() implementation: spawn an isolated child `pi` process, stream-parse
 * its JSON event log, aggregate usage, and return the final answer.
 *
 * The child runs `pi --mode json -p --no-session`, mirroring the bundled
 * subagent example. The prompt is piped on stdin and the system prompt is
 * handed over as a temp file, so neither is subject to the argv size limit and
 * neither can be mistaken for a path by the host's prompt resolver.
 *
 * With a schema, the child is instructed to emit JSON only, which we parse +
 * validate (one corrective retry on failure).
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { assertSchemaSupported, type ValidationResult, validate } from "./validate.ts";
import { type AgentOptions, type AgentUsage, emptyUsage, type JsonSchema } from "./types.ts";

/** Live progress signalled while a child runs. */
export interface AgentProgressPatch {
  state?: "running" | "done" | "failed";
  model?: string;
  tokens?: number;
  cost?: number;
  toolCalls?: number;
  lastToolName?: string;
  /** 1-based child spawn number; > 1 means a schema retry is under way. */
  attempt?: number;
}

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

interface Message {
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
}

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

interface ChildSpec {
  args: string[];
  cwd: string;
  /** Combined system prompt text, written to a temp file at spawn time. */
  system?: string;
}

/** Resolve options (including any named agent) into concrete spawn inputs. */
const buildSpec = (options: AgentOptions, defaultCwd: string): ChildSpec => {
  const cwd = options.cwd ?? defaultCwd;
  const named = options.agentType ? loadNamedAgent(cwd, options.agentType) : undefined;
  const args = ["--mode", "json", "-p", "--no-session"];
  const model = options.model ?? named?.model;
  if (model) args.push("--model", model);
  if (options.effort) args.push("--thinking", options.effort);
  const tools = normalizeTools(options.tools) ?? named?.tools;
  if (tools) {
    if (tools.length === 0) args.push("--no-tools");
    else args.push("--tools", tools.join(","));
  }
  const systemParts = [named?.systemPrompt, options.system].filter(
    (part): part is string => typeof part === "string" && part.trim().length > 0,
  );
  return { args, cwd, system: systemParts.length > 0 ? systemParts.join("\n\n") : undefined };
};

interface TempPrompt {
  dir: string;
  filePath: string;
}

const writeTempPrompt = (text: string): TempPrompt => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ultracode-"));
  const filePath = path.join(dir, "system-prompt.md");
  fs.writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600 });
  return { dir, filePath };
};

const removeTempPrompt = (temp: TempPrompt | undefined): void => {
  if (!temp) return;
  try {
    fs.rmSync(temp.dir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
};

const schemaInstruction = (schema: JsonSchema): string =>
  [
    "\n\n---",
    "Respond with ONLY a single JSON value matching this JSON Schema.",
    "No prose, no explanation, no markdown code fences.",
    `JSON Schema:\n${JSON.stringify(schema)}`,
  ].join("\n");

interface SpawnOutcome {
  messages: Message[];
  usage: AgentUsage;
  toolCalls: number;
  exitCode: number;
  stderr: string;
}

/** Spawn one child agent and resolve when it exits. */
const spawnOnce = async (
  prompt: string,
  spec: ChildSpec,
  attempt: number,
  signal: AbortSignal | undefined,
  onProgress: ((patch: AgentProgressPatch) => void) | undefined,
): Promise<SpawnOutcome> => {
  if (signal?.aborted) return { messages: [], usage: emptyUsage(), toolCalls: 0, exitCode: 1, stderr: "canceled" };
  const temp = spec.system ? writeTempPrompt(spec.system) : undefined;
  try {
    const args = temp ? [...spec.args, "--append-system-prompt", temp.filePath] : spec.args;
    return await new Promise<SpawnOutcome>((resolve) => {
      const invocation = getPiInvocation(args);
      const usage = emptyUsage();
      const messages: Message[] = [];
      let toolCalls = 0;
      let stderr = "";
      let buffer = "";
      let aborted = false;
      let settled = false;

      onProgress?.({ state: "running", attempt });

      const proc = spawn(invocation.command, invocation.args, {
        cwd: spec.cwd,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, PI_ULTRACODE_CHILD: "1" },
      });

      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const kill = () => {
        aborted = true;
        proc.kill("SIGTERM");
        // `proc.killed` only says a signal was delivered — it is already true
        // here — so escalation has to ask whether the child actually died.
        killTimer = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        }, 4000);
        killTimer.unref?.();
      };

      const settle = (exitCode: number): void => {
        if (settled) return;
        settled = true;
        if (killTimer) clearTimeout(killTimer);
        signal?.removeEventListener("abort", kill);
        resolve({ messages, usage, toolCalls, exitCode, stderr });
      };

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
              // Provider total for the turn: unlike input+output it counts cache
              // reads and writes. Summed per turn so it stays comparable with
              // cost, which is also a per-turn sum. Falsy total means the
              // provider omitted it, so fall back to the components.
              usage.totalTokens +=
                u.totalTokens ||
                (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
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
        settle(aborted ? 1 : (code ?? 0));
      });
      proc.on("error", (err) => {
        stderr += String(err);
        settle(1);
      });

      // The prompt travels on stdin: pi joins piped stdin into the initial
      // message, which keeps large fan-in prompts clear of the argv limit.
      proc.stdin.on("error", () => {
        /* child may exit before reading the prompt */
      });
      proc.stdin.end(prompt, "utf8");

      if (signal) {
        if (signal.aborted) kill();
        else signal.addEventListener("abort", kill, { once: true });
      }
    });
  } finally {
    removeTempPrompt(temp);
  }
};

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
    const outcome = await spawnOnce(fullPrompt, spec, attempts, signal, onProgress);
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
    if (run.exitCode !== 0) fail(`exit ${run.exitCode} on retry`);
    text = finalAssistantText(run.messages);
    parsed = tryParse();
    if (parsed.error) fail(parsed.error);
  }
  return finish(parsed.value);
};
