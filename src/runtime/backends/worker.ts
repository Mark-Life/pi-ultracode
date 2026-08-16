/**
 * Worker side of the SDK backend: one pi `AgentSession` per child request,
 * several in flight at once inside a single thread.
 *
 * The thread is pinned to one cwd, because pi clears its extension cache
 * whenever the cwd changes and every session re-runs the extension factories.
 * Everything that can be built once per worker — auth, model registry,
 * settings — is; everything session-scoped is rebuilt per request so no state
 * bleeds between children.
 */

import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import type {
  AgentSession,
  AgentSessionEvent,
  createAgentSession,
  ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import { type AgentUsage, emptyUsage } from "../types.ts";
import type { ChildMessage, ChildSpec, SpawnOutcome } from "./types.ts";
import type { WorkerInbound, WorkerOutbound, WorkerRunRequest } from "./sdk.ts";

const port = parentPort;
if (!port) throw new Error("pi-ultracode sdk worker was loaded outside a worker thread");

type Sdk = typeof import("@earendil-works/pi-coding-agent");
type SessionOptions = NonNullable<Parameters<typeof createAgentSession>[0]>;
type ThinkingLevel = NonNullable<SessionOptions["thinkingLevel"]>;
type RegistryModel = ReturnType<ModelRegistry["getAll"]>[number];
type MessageEndEvent = Extract<AgentSessionEvent, { type: "message_end" }>;
type SessionMessage = MessageEndEvent["message"];

const input = (workerData as { cwd?: string; sdkEntry?: string } | null) ?? {};
const workerCwd = input.cwd ?? process.cwd();

/**
 * The parent resolves pi for us and passes the absolute entry, because this
 * thread has plain node resolution and an installed extension has no
 * pi-coding-agent above it. The bare specifier is only the dev-checkout
 * fallback.
 */
const sdkEntry = input.sdkEntry ?? "@earendil-works/pi-coding-agent";

/** pi's `--model` resolver: the same fuzzy match the CLI applies, or nothing. */
type CliModelResolver = (options: {
  cliModel?: string;
  modelRegistry: ModelRegistry;
}) => { model?: RegistryModel; thinkingLevel?: ThinkingLevel; error?: string };

/**
 * Load `resolveCliModel` by absolute path: the package `exports` map has only
 * ".", so the deep import only works from a file path. Sharing pi's resolver is
 * what keeps `model: "sonnet"` meaning the same thing on both backends.
 */
const loadCliModelResolver = async (entry: string): Promise<CliModelResolver | undefined> => {
  try {
    const base = entry.startsWith("file:") ? entry : pathToFileURL(entry).href;
    const module: unknown = await import(new URL("core/model-resolver.js", base).href);
    const resolve = (module as { resolveCliModel?: CliModelResolver }).resolveCliModel;
    return typeof resolve === "function" ? resolve : undefined;
  } catch {
    return undefined;
  }
};

const loadRuntime = async () => {
  const sdk = (await import(sdkEntry)) as Sdk;
  const agentDir = sdk.getAgentDir();
  const authStorage = sdk.AuthStorage.create();
  return {
    sdk,
    agentDir,
    authStorage,
    modelRegistry: sdk.ModelRegistry.create(authStorage),
    settingsManager: sdk.SettingsManager.create(workerCwd, agentDir),
    resolveCliModel: await loadCliModelResolver(sdkEntry),
  };
};

type Runtime = Awaited<ReturnType<typeof loadRuntime>>;

let runtimePromise: Promise<Runtime> | undefined;

/** Imported once per worker; every session in it shares the module graph. */
const useRuntime = (): Promise<Runtime> => (runtimePromise ??= loadRuntime());

/**
 * Fault injection for this backend's own crash test. A child prompt can never
 * reach it unless the host explicitly turns it on.
 */
const CRASH_PROMPT = "__ultracode_worker_crash__";
const faultsEnabled = process.env.PI_ULTRACODE_WORKER_FAULTS === "1";

const THINKING_LEVELS = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh"]);

const describeModel = (model: RegistryModel): string => `${model.provider}/${model.id}`;

const listModels = (models: RegistryModel[]): string => {
  const shown = models.slice(0, 8).map(describeModel).join(", ");
  return models.length > 8 ? `${shown}, … (${models.length} total)` : shown;
};

const ambiguous = (pattern: string, matches: RegistryModel[]): Error =>
  new Error(
    `model "${pattern}" is ambiguous: it matches ${matches.length} models (${listModels(matches)}). Pass the exact provider/id.`,
  );

/**
 * Match one model pattern. Exact `provider/id` wins, then an exact bare id,
 * then a case-insensitive substring. Anything that matches nothing or more than
 * one thing is an error naming the candidates: a child that quietly runs on the
 * wrong model is worse than a child that does not run.
 */
const matchModel = (pattern: string, models: RegistryModel[]): RegistryModel => {
  const needle = pattern.trim().toLowerCase();
  if (!needle) throw new Error("model pattern is empty");

  const canonical = models.filter((model) => describeModel(model).toLowerCase() === needle);
  if (canonical.length === 1) return canonical[0]!;
  if (canonical.length > 1) throw ambiguous(pattern, canonical);

  const byId = models.filter((model) => model.id.toLowerCase() === needle);
  if (byId.length === 1) return byId[0]!;
  if (byId.length > 1) throw ambiguous(pattern, byId);

  const partial = models.filter(
    (model) =>
      describeModel(model).toLowerCase().includes(needle) ||
      (model.name ?? "").toLowerCase().includes(needle),
  );
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1) throw ambiguous(pattern, partial);

  throw new Error(`model "${pattern}" matched nothing. Known models include: ${listModels(models)}`);
};

interface ResolvedModel {
  model: RegistryModel;
  thinkingLevel?: ThinkingLevel;
}

/**
 * Resolve `options.model`, including pi's `pattern:thinkinglevel` shorthand.
 *
 * pi's own resolver runs first, so a short pattern picks the same model the
 * `--model` flag would; the local matcher is the fallback for a pi whose
 * internals have moved, and it refuses an ambiguous pattern rather than guess.
 * The full pattern is tried first, since some model ids contain a colon.
 */
const resolveModel = (pattern: string, runtime: Runtime): ResolvedModel => {
  if (runtime.resolveCliModel) {
    const resolved = runtime.resolveCliModel({
      cliModel: pattern,
      modelRegistry: runtime.modelRegistry,
    });
    if (resolved.model) return { model: resolved.model, thinkingLevel: resolved.thinkingLevel };
    throw new Error(resolved.error ?? `model "${pattern}" matched nothing`);
  }
  // `getAvailable()` overreports — it lists models whose provider key is not
  // configured in this process — so match over everything and let the provider
  // report a missing key.
  const models = runtime.modelRegistry.getAll();
  try {
    return { model: matchModel(pattern, models) };
  } catch (error) {
    const colon = pattern.lastIndexOf(":");
    const suffix = colon === -1 ? "" : pattern.slice(colon + 1);
    if (colon > 0 && THINKING_LEVELS.has(suffix)) {
      return {
        model: matchModel(pattern.slice(0, colon), models),
        thinkingLevel: suffix as ThinkingLevel,
      };
    }
    throw error;
  }
};

interface ContentPart {
  type: string;
  text?: string;
  name?: string;
}

const projectContent = (
  raw: string | ReadonlyArray<ContentPart>,
): NonNullable<ChildMessage["content"]> =>
  typeof raw === "string"
    ? [{ type: "text", text: raw }]
    : raw.map((part) => ({ type: part.type, text: part.text, name: part.name }));

/** Project an SDK message onto the transport-independent shape, clone-safe by construction. */
const projectMessage = (message: SessionMessage): ChildMessage => {
  if (message.role === "assistant") {
    const usage = message.usage;
    return {
      role: message.role,
      content: projectContent(message.content),
      model: message.model,
      stopReason: message.stopReason,
      errorMessage: message.errorMessage,
      usage: {
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        totalTokens: usage.totalTokens,
        cost: { total: usage.cost.total },
      },
    };
  }
  if (message.role === "user" || message.role === "toolResult" || message.role === "custom") {
    return { role: message.role, content: projectContent(message.content) };
  }
  // Bash executions and summaries carry no LLM content.
  return { role: message.role };
};

const addUsage = (total: AgentUsage, message: ChildMessage): void => {
  const usage = message.usage;
  total.turns++;
  if (!usage) return;
  total.input += usage.input ?? 0;
  total.output += usage.output ?? 0;
  total.cacheRead += usage.cacheRead ?? 0;
  total.cacheWrite += usage.cacheWrite ?? 0;
  total.cost += usage.cost?.total ?? 0;
  // Same per-turn sum the subprocess backend keeps, so totals stay comparable.
  // `getSessionStats()` is not it: its total is a component sum, not the
  // provider's.
  total.totalTokens +=
    usage.totalTokens ||
    (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
};

const send = (message: WorkerOutbound): void => {
  port.postMessage(message);
};

interface ActiveChild {
  canceled: boolean;
  session?: AgentSession;
}

const active = new Map<number, ActiveChild>();

/** Build the loader ourselves: `createAgentSession` has no hook for extra system prompt text. */
const buildLoader = async (cwd: string, system: string, runtime: Runtime) => {
  // `appendSystemPrompt` appends; `systemPrompt` would replace pi's own.
  const loader = new runtime.sdk.DefaultResourceLoader({
    cwd,
    agentDir: runtime.agentDir,
    settingsManager: runtime.settingsManager,
    appendSystemPrompt: [system],
  });
  await loader.reload();
  return loader;
};

const buildOptions = async (spec: ChildSpec, runtime: Runtime): Promise<SessionOptions> => {
  const { authStorage, modelRegistry, settingsManager, sdk } = runtime;
  const resolved = spec.model ? resolveModel(spec.model, runtime) : undefined;
  const options: SessionOptions = {
    cwd: spec.cwd,
    authStorage,
    modelRegistry,
    settingsManager,
    // No session file: children are not resumable conversations.
    sessionManager: sdk.SessionManager.inMemory(spec.cwd),
    // A child session rediscovers every extension, ours included, so the env
    // guard alone would not stop it registering the tool it is running under.
    excludeTools: ["Ultracode"],
    model: resolved?.model,
    thinkingLevel: spec.thinking ?? resolved?.thinkingLevel,
  };
  if (spec.tools) {
    if (spec.tools.length === 0) options.noTools = "all";
    else options.tools = spec.tools;
  }
  if (spec.system) options.resourceLoader = await buildLoader(spec.cwd, spec.system, runtime);
  return options;
};

/**
 * Re-read the files a fresh `pi` process would read. Without this a worker
 * serves every child from the snapshot it took when it started, so a default
 * model changed or a token rotated mid-session would reach subprocess children
 * and never these.
 */
const refreshHostState = async (runtime: Runtime): Promise<void> => {
  try {
    runtime.authStorage.reload();
    await runtime.settingsManager.reload();
  } catch {
    /* a stale snapshot still runs; a failed re-read must not fail the child */
  }
};

const runRequest = async (request: WorkerRunRequest): Promise<void> => {
  const { id, prompt, spec } = request;

  if (faultsEnabled && prompt.trim() === CRASH_PROMPT) {
    // Deliberately unhandled: proves the parent survives a worker that dies.
    void Promise.reject(new Error("injected sdk worker fault"));
    return;
  }

  const child: ActiveChild = { canceled: false };
  active.set(id, child);

  const usage = emptyUsage();
  let messages: ChildMessage[] = [];
  let toolCalls = 0;
  let lastToolName: string | undefined;

  const finish = (outcome: SpawnOutcome, aborted: boolean): void => {
    active.delete(id);
    send({ kind: "result", id, outcome, aborted });
  };

  let session: AgentSession | undefined;
  try {
    const runtime = await useRuntime();
    await refreshHostState(runtime);
    const created = await runtime.sdk.createAgentSession(await buildOptions(spec, runtime));
    session = created.session;
    child.session = session;
    if (child.canceled) {
      finish({ messages: [], usage, toolCalls: 0, exitCode: 1, stderr: "canceled" }, true);
      return;
    }

    const unsubscribe = session.subscribe((event) => {
      // A subscriber that throws would take down the whole worker, and with it
      // every sibling session in it.
      try {
        if (event.type === "message_end") {
          const message = projectMessage(event.message);
          messages.push(message);
          if (message.role !== "assistant") return;
          addUsage(usage, message);
          const calls = (message.content ?? []).filter((part) => part.type === "toolCall");
          toolCalls += calls.length;
          lastToolName = calls[calls.length - 1]?.name ?? lastToolName;
          send({
            kind: "progress",
            id,
            patch: {
              tokens: usage.totalTokens,
              cost: usage.cost,
              toolCalls,
              model: message.model,
              lastToolName,
            },
          });
        } else if (event.type === "agent_end") {
          // Authoritative final transcript, same as the JSON stream's.
          messages = event.messages.map(projectMessage);
        } else if (event.type === "tool_execution_start") {
          lastToolName = event.toolName;
          send({ kind: "progress", id, patch: { lastToolName } });
        }
      } catch {
        /* progress is best-effort; never let it escape */
      }
    });

    try {
      // A prompt starting with "/" would otherwise be matched against commands
      // and prompt templates rather than sent to the model.
      await session.prompt(prompt, { expandPromptTemplates: false });
    } finally {
      unsubscribe();
    }

    // An in-loop schema repair turn lands here: the session is still alive and
    // holds the conversation, so a validation error could be fed back with
    // another `session.prompt()` instead of paying for a fresh child.

    const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
    const aborted = child.canceled || lastAssistant?.stopReason === "aborted";
    if (aborted) {
      // `prompt()` resolves the same way whether the run finished or was
      // aborted; `stopReason` is the only signal.
      finish({ messages, usage, toolCalls, exitCode: 1, stderr: "canceled" }, true);
      return;
    }
    // A model error is not a non-zero exit: `pi --mode json` exits 0 for it too,
    // and `runAgent` reads the same `stopReason` here as it does there. Reporting
    // it as an exit code would journal the identical failure under a different
    // text depending on the transport.
    finish({ messages, usage, toolCalls, exitCode: 0, stderr: "" }, false);
  } catch (error) {
    finish({ messages, usage, toolCalls, exitCode: 1, stderr: String(error) }, false);
  } finally {
    try {
      session?.dispose();
    } catch {
      /* a failed teardown must not outlive the child */
    }
  }
};

const cancel = (id: number): void => {
  const child = active.get(id);
  if (!child) return;
  child.canceled = true;
  // Abort resolves the in-flight prompt; the run reports itself as canceled.
  void child.session?.abort().catch(() => {
    /* already stopping */
  });
};

port.on("message", (message: WorkerInbound) => {
  if (message.kind === "cancel") {
    cancel(message.id);
    return;
  }
  void runRequest(message).catch((error) => {
    send({
      kind: "result",
      id: message.id,
      outcome: {
        messages: [],
        usage: emptyUsage(),
        toolCalls: 0,
        exitCode: 1,
        stderr: `sdk child failed: ${String(error)}`,
      },
      aborted: false,
    });
  });
});
