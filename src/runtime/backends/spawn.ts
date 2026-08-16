/**
 * Subprocess backend: every child is an isolated `pi --mode json -p
 * --no-session` process, mirroring the bundled subagent example.
 *
 * The prompt is piped on stdin and the system prompt is handed over as a temp
 * file, so neither is subject to the argv size limit and neither can be
 * mistaken for a path by the host's prompt resolver.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type AgentUsage, emptyUsage } from "../types.ts";
import type {
  AgentBackend,
  AgentProgressPatch,
  ChildMessage,
  ChildRunRequest,
  ChildSpec,
  SpawnOutcome,
} from "./types.ts";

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

/** Turn the transport-independent spec into pi's argv. */
const specToArgs = (spec: ChildSpec): string[] => {
  const args = ["--mode", "json", "-p", "--no-session"];
  if (spec.model) args.push("--model", spec.model);
  if (spec.thinking) args.push("--thinking", spec.thinking);
  if (spec.tools) {
    if (spec.tools.length === 0) args.push("--no-tools");
    else args.push("--tools", spec.tools.join(","));
  }
  return args;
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
    const baseArgs = specToArgs(spec);
    const args = temp ? [...baseArgs, "--append-system-prompt", temp.filePath] : baseArgs;
    return await new Promise<SpawnOutcome>((resolve) => {
      const invocation = getPiInvocation(args);
      const usage: AgentUsage = emptyUsage();
      const messages: ChildMessage[] = [];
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

      const handleEvent = (event: { type?: string; message?: ChildMessage; messages?: ChildMessage[] }): void => {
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

export const spawnBackend: AgentBackend = {
  name: "spawn",
  runChild: ({ prompt, spec, attempt, signal, onProgress }: ChildRunRequest) =>
    spawnOnce(prompt, spec, attempt, signal, onProgress),
};
