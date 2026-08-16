# pi-ultracode

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![Pi Extension](https://img.shields.io/badge/pi-extension-blueviolet)](https://github.com/badlogic/pi-mono)

Dynamic ultracodes for the [Pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) — a port of Claude Code's dynamic workflows.

An ultracode is a small JavaScript orchestration script that runs **outside** the
main chat context. It coordinates many child `pi` agents through injected
globals (`agent`, `parallel`, `phase`, `log`), keeps intermediate results in
plain variables, and returns one final value back into the conversation. Use it
for fan-out/fan-in work: codebase audits, multi-dimension review with
independent verification, design panels, staged migrations.

There are two ways to run one:

- **`Ultracode` tool** — the model authors a script inline and calls the tool
  mid-conversation. This is the *dynamic* path: no file needed, the returned
  value comes straight back as the tool result. See
  [Model-authored ultracodes](#model-authored-ultracodes-the-ultracode-tool).
- **`/ultracode` command** — you run a saved script file by path. See
  [Usage](#usage).

Both share the same runtime, globals, persistence, and progress streaming.

## How it works

An ultracode's body runs inside an async function with the ultracode globals
bound. Each `agent()` call runs one isolated child — by default a
`pi --mode json -p --no-session` subprocess — streams its JSON event log, and
returns the final answer (parsed + schema-validated when a schema is given).
There is a faster in-process child too, see [Backends](#backends).
The script is **not** sandboxed: it runs
with the host process's privileges and can reach anything Node can. Read a script
before you run it. Child agents are spawned with `PI_ULTRACODE_CHILD=1`,
which suppresses the `Ultracode` tool inside them so an ultracode cannot recursively
launch more ultracodes.

## Install

```bash
# One-shot (no install):
pi -e /path/to/pi-ultracode/src/index.ts

# Or install into settings (global):
pi install /path/to/pi-ultracode

# Or from GitHub (once published):
pi install github:Mark-Life/pi-ultracode
```

## Usage

```text
/ultracode <path> [jsonArgs]              Run an ultracode script
/ultracode <path> --resume <runId>        Run it, reusing that run's agent results
/ultracode --resume <runId>               Same, re-reading the script that run used
/ultracodes                               Browse runs (live + recorded)
/ultracodes cancel [runId]                Stop a live run
```

`<path>` resolves against the cwd and `.pi/ultracode/`. A path that escapes the
working directory is refused unless `PI_ULTRACODE_ALLOW_OUTSIDE=1` is set.
Trailing JSON is parsed and exposed to the script as the `args` global.

`--resume <runId>` and `--retry-failed` may sit anywhere: before the path, after
it, or after the JSON. `--resume` without a run id is refused, so a mistyped
resume never turns into a full live re-run. See [Resume](#resume).

A run started from `/ultracode` is cancellable three ways: `/ultracodes cancel`,
the `ctrl+shift+u` shortcut, or `c` in the `/ultracodes` overlay. Cancelling kills
in-flight children.

```text
/ultracode examples/smoke.ultracode.js
/ultracode examples/bug-sweep.ultracode.js {"areas":["api","auth"]}
```

Kill, edit, resume — the second command pays only for the agents whose prompt or
options changed:

```text
/ultracode examples/bug-sweep.ultracode.js {"areas":["api","auth"]}   # ctrl+shift+u to stop
/ultracode --resume uc_3f21a90c4b7 --retry-failed
```

### Resume

A resume re-runs the whole script, but every `agent()` call already recorded in
the named run's `journal.jsonl` returns its recorded result: no child process, no
tokens, no cost. The new run gets its own runId and run dir; the prior run dir is
only ever read.

A call is matched by content: `sha256` of the prompt plus `schema`, `model`,
`agentType`, `tools`, `system`, `effort` and `cwd`. `label` and `phase` are
display-only, so renaming a call keeps its result. `tools` is normalized first,
so `"a,b"` and `["a","b"]` match.

Replay is prefix-only. The first call with no match closes the journal —
everything after it runs live. Under a content key, an unchanged call downstream
of a changed one would otherwise be served a result computed from input that no
longer exists.

Results for one key form a queue. Two calls that share a key are interchangeable,
but the queue is filled in completion order and drained in call order, so the
label and timings shown for a replayed call can belong to a sibling call.

Failed calls replay as failures, so a dead agent is not silently re-billed. Pass
`--retry-failed` to run those live instead; their slot in the queue is kept, so
every successful call after them still replays.

A cancelled call is never journaled. Kill a run and the agents that were in
flight or still queued are simply absent from the journal, so the resume redoes
them.

An unknown runId, a run with no journal, or a journal with nothing left to reuse
is refused rather than run live, because a resume that quietly spawns everything
again is a billing surprise.

Without a path, the script is re-read from the prior run's recorded `scriptPath`,
falling back to the `script.js` copy in its run dir (you get a notify line when
that happens). Without a JSON tail, the prior run's `args` are reused.

The summary names both runs — `(run uc_new, resumed from uc_old)` — and counts
replays: `12 agents (7 replayed)`. Replayed agents add nothing to the token, cost
or tool-call totals.

## Model-authored ultracodes (the `Ultracode` tool)

Loading the extension also registers an `Ultracode` tool the model can call on its
own when a task decomposes into many independent sub-tasks. The model writes the
orchestration script (same `meta` + globals contract as a file ultracode) and
passes it inline:

```jsonc
// tool call the model emits:
{
  "name": "Ultracode",
  "arguments": {
    "script": "export const meta = { name: 'audit', description: '...' }\nphase('Scan')\nconst hits = await parallel(areas.map(a => () => agent('audit '+a, { schema: FINDINGS })))\nreturn { findings: hits.filter(Boolean).flatMap(h => h.findings) }",
    "args": { "areas": ["api", "auth"] }
  }
}
```

The script runs outside the main context, streams live progress, and its `return`
value comes back as the tool result for the model to act on. `args` is exposed to
the script as the `args` global. The tool is suppressed inside spawned child
agents (via `PI_ULTRACODE_CHILD`) so ultracodes cannot nest into themselves.

The tool result prints the runId, so the model can fix a script and call the tool
again with `resumeFromRunId` set to that id — same replay rules as
[Resume](#resume). `resumeRetryFailed: true` is the `--retry-failed` equivalent.

To scope a session to only this tool (e.g. for testing): `pi --tools Ultracode`.

## Writing an ultracode

```js
export const meta = {
  name: 'bug-sweep',
  description: 'Parallel bug sweep with independent verification',
  phases: [
    { title: 'Map', detail: 'reviewers scan different areas' },
    { title: 'Verify', detail: 'independent confirmation' },
  ],
}

const FINDINGS = { /* JSON Schema */ }

phase('Map')
const mapped = await parallel(
  ['api', 'ui', 'db'].map((area) => () =>
    agent(`Review the ${area} area for concrete bugs.`, {
      label: `map:${area}`, phase: 'Map', schema: FINDINGS,
    }),
  ),
)

const findings = mapped.filter(Boolean).flatMap((r) => r.findings)
log(`Mapped ${findings.length} findings`)

return { findings }
```

### Globals

| Global | Signature | Notes |
| --- | --- | --- |
| `agent` | `(prompt, options?) => Promise<result>` | Spawns one child agent. Returns parsed object when `options.schema` is set, else the final text. Resolves `null` when the child fails after retries. It throws only for a breached ceiling or a schema the runtime cannot enforce — both are the run's mistake, not the child's. |
| `parallel` | `(tasks: Array<() => Promise<T>>) => Promise<Array<T \| null>>` | A thrown task yields `null` (so `.filter(Boolean)` works). Concurrency is capped run-wide, not per call. |
| `pipeline` | `(items, ...stages) => Promise<unknown[]>` | Every item through every stage, no barrier between stages. A stage that throws or returns `null`/`undefined` drops that item to `null`. See [`pipeline`](#pipeline). |
| `phase` | `(title) => void` | Marks a phase boundary in the progress timeline. |
| `log` | `(message) => void` | Appends a status line. |
| `args` | `unknown` | The trailing JSON passed to `/ultracode`. |

`Date` and `Math` are also bound, minus their clock and dice: `Date.now()`,
`new Date()` with no arguments, `Date()` called as a function and `Math.random()`
throw. A resume replays a script by re-running it, and a script that reads the
clock cannot replay. Pass a timestamp through `args`, or stamp the result after
the run. Everything else works — `new Date(ms)`, `new Date(iso)`, `Date.parse`,
`Date.UTC`, the rest of `Math`.

The guard is a `Proxy` over the injected bindings, so two details differ from the
plain globals: patching them (`Date.now = …`, `Math.random = …`) throws instead
of silently changing the host, and `x.constructor === Date` is false — test dates
with `instanceof Date`. It catches accidents, not evasion: `globalThis.Date`,
`crypto.randomUUID()`, `performance.now()` and `process.hrtime()` all still read
live values, and any of them in a prompt makes that call miss on resume.

### `pipeline`

Two `parallel` calls in a row have a barrier between them: nothing starts stage 2
until the slowest item finishes stage 1. `pipeline` has none — item A can be in
stage 3 while item B is still in stage 1, so the wall clock is the slowest single
chain, not the sum of the per-stage maxima.

```js
// Barrier: draft waits for the slowest scan, polish for the slowest draft.
const scans = await parallel(files.map((f) => () => agent(`Scan ${f}`)))
const drafts = await parallel(scans.map((s) => () => agent(`Draft a fix for ${s}`)))

// No barrier: a quick file is being polished while a slow one is still scanned.
const fixes = await pipeline(
  files,
  (file) => agent(`Scan ${file}`),
  (scan, file) => agent(`Draft a fix for ${file}: ${scan}`),
  (draft, file, i) => agent(`Polish ${draft}`, { label: `polish:${i}:${file}` }),
)
```

The first stage's `prev` is the item itself; after that each stage is called as
`(prevResult, originalItem, index)`, so a late stage can label its work without
stage 1 threading context through its return value. Results stay in input order.
An item that throws or returns `null`/`undefined` in some stage skips its
remaining stages and lands as `null`; the other items keep going.

There is no concurrency limiter of its own. `agent()` takes the run-wide permit,
which is what needs bounding; a pure transform stage is free.

### `agent` options

| Option | Type | Meaning |
| --- | --- | --- |
| `label` | `string` | Progress label, e.g. `review:auth`. |
| `phase` | `string` | Phase grouping (defaults to current phase). |
| `schema` | JSON Schema | Forces JSON output; parsed + validated, one corrective retry on failure. See [Schema validation](#schema-validation). |
| `model` | `string` | `pi --model` pattern. Defaults to Pi's default model. |
| `effort` | `off`…`xhigh` | Mapped to `pi --thinking`. |
| `tools` | `string[]` | `undefined` = default toolset; `[]` = `--no-tools`; non-empty = `--tools a,b`. |
| `system` | `string` | Extra system prompt for the child. |
| `agentType` | `string` | Named agent from `.pi/agents/<name>.md` or `~/.pi/agent/agents/<name>.md`, used as system prompt. |
| `cwd` | `string` | Working directory for the child. |

### Schema validation

A schema is checked twice: the schema itself before any child is spawned, then
the child's JSON against it. Checking runs on typebox's JSON Schema engine, so a
plain schema object is enforced as written — tuple `items`, `oneOf`, `$ref` and
the bounds keywords are all checked.

A keyword the runtime cannot enforce throws instead of being silently ignored,
which is what earlier versions did. Enforced:

| Applies to | Keywords |
| --- | --- |
| any value | `type` (including `integer` and `["string","null"]` unions), `enum`, `const` |
| objects | `properties`, `patternProperties`, `propertyNames`, `additionalProperties`, `unevaluatedProperties`, `required`, `minProperties`, `maxProperties`, `dependentRequired`, `dependentSchemas` |
| arrays | `items` (one schema or a tuple), `prefixItems`, `additionalItems`, `unevaluatedItems`, `contains`, `minContains`, `maxContains`, `minItems`, `maxItems`, `uniqueItems` |
| strings | `minLength`, `maxLength`, `pattern`, `format` |
| numbers | `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf` |
| composition | `allOf`, `anyOf`, `oneOf`, `not`, `if`/`then`/`else`, `$ref` (local pointers), `$defs`, `definitions` |

Ignored on purpose, because they assert nothing: `$schema`, `$comment`, `title`,
`description`, `default`, `example`, `examples`, `deprecated`, `readOnly`,
`writeOnly`, `contentEncoding`, `contentMediaType`.

Everything else is refused by name and JSON path, up to eight problems at a time:

```text
agent() schema cannot be enforced: schema.properties.findings.items[1].type: unknown type "strng"; schema: unsupported keyword "nullable"; use type: ["<type>", "null"]
agent() schema cannot be enforced: schema.items: expected a schema object, got string
```

That covers a keyword whose value has the wrong shape (`items: "string"` would
switch item checking off entirely), an unknown `format`, a `$ref` that does not
resolve or that lands on a node which is not a schema (`#/$defs` where you meant
`#/$defs/Finding`), and any key that is not JSON Schema.

The check runs before the call takes a concurrency permit, so a bad schema costs
nothing and journals nothing. It **throws** out of `agent()` rather than
resolving `null`: an unenforceable schema is an author mistake, and a fan-out of
500 would otherwise report 500 identical failures instead of stopping at the
first. Inside a `parallel()`/`pipeline()` batch the batch rejects once its
siblings settle.

## Artifacts

Each run is recorded under `.pi/ultracode/runs/uc_<id>/`:

- `run.json` — run record (status, phases, per-agent progress, token/cost totals, script args, result).
- `script.js` — a copy of the script that ran.
- `journal.jsonl` — one line per `agent()` call: a `started` line, then a `result`
  line carrying the value, error, attempts, tokens, cost and duration. Written
  with `appendFileSync` before the call's promise resolves, so a killed run keeps
  what it finished. This is the file `--resume` reads.

## Backends

Child agents run through one of two transports. `spawn` is the default; `sdk`
is about 3x faster per child and opt-in.

| Backend | A child is | Per child, warm |
| --- | --- | --- |
| `spawn` (default) | a `pi --mode json -p --no-session` subprocess | 5.84-6.05 s |
| `sdk` | an in-process pi session inside a worker thread | 1.69-1.80 s |

Same machine, same model, same prompt. The gap is startup: the subprocess
re-reads settings and re-discovers packages and extensions for every child. Over
a 100-agent run that is minutes of pure boot.

Opt in for a session:

```bash
PI_ULTRACODE_BACKEND=sdk pi
```

A value that is neither `spawn` nor `sdk` stops the run before any child starts
(`PI_ULTRACODE_BACKEND must be one of spawn, sdk, got "x"`). The transport that
ran is recorded in `run.json` and named in the summary header —
`(run uc_3f21a90c4b7, sdk backend)` — so a reader can tell which one produced a
run.

`spawn` stays the default while the SDK path burns in. It is faster and better
typed, but it has not yet carried a wide fan-out inside a live TUI.

### `sdk` needs a node host

On bun, `sdk` falls back to `spawn` and you get one warning line per run (in the
transcript and as a notification), not one per child. bun ignores the worker's
`stdout`/`stderr` capture options — `worker.stdout` is `null` — so anything a
child printed would land in your terminal and corrupt the TUI. The check reads
the host runtime, not the platform, so bun on Linux falls back too.

### Caveats for `sdk`

**A worker crash fails every child in that worker.** One worker serves every
child sharing a cwd, so a crash takes down its siblings with it. They become
ordinary agent failures (`null`), the script keeps running, and the journal still
holds everything already finished — raise nothing, just resume. A cancelled child
that does not stop within 5 s also costs the worker; the reason lands in the
transcript.

**Project trust is not resolved per cwd.** An SDK session trusts the directory it
is handed, so `agent(prompt, { cwd })` pointed at an unfamiliar project loads
that project's `.pi/extensions/` without asking. Point children at code you
trust. The worker's output capture covers `process.stdout` and `process.stderr`
inside the thread — a child's `console.log` is captured — but not the file
descriptors themselves, so a project extension writing to fd 1 directly still
reaches your terminal. Same trust boundary, same answer.

**A worker is retired after a couple of idle seconds.** Children of one run
share it; a script that pauses longer than that between agents pays the worker
start again (about 300 ms). Node's stdio capture keeps a live worker's port
referenced, so nothing else would let a non-interactive host (`pi -p`) exit.

Children run the pi that loaded this extension, which is the one you are typing
into: the worker is handed the host's own SDK path. `PI_ULTRACODE_BIN` does not
apply to this path — there is no binary to point at.

`model` patterns go through pi's own `--model` resolver, so `sonnet` means the
same thing on both backends.

The journal key does not include the backend, so a run started under `spawn`
resumes under `sdk` and back. A recorded result is a value; which transport
produced it does not change it. A child that died with its worker is not a
value, so it is left out of the journal: a plain resume runs it again instead of
replaying `null`.

## Environment variables

- `PI_ULTRACODE_BACKEND=spawn|sdk` — transport for child agents. Default `spawn`.
  See [Backends](#backends).
- `PI_ULTRACODE_NO_CONFIRM=1` — skip the `/ultracode` pre-run confirmation prompt. The
  prompt fails closed: a host with no confirm dialog refuses the run until this is set.
- `PI_ULTRACODE_ALLOW_OUTSIDE=1` — allow `/ultracode` to run a script from outside the
  working directory. Off by default, symlinks included.
- `PI_ULTRACODE_BIN=<path>` — override the `pi` binary used to spawn child agents.
  `spawn` backend only.
- `PI_ULTRACODE_CHILD=1` — set automatically on spawned child agents; suppresses the
  `Ultracode` tool inside them to prevent recursive ultracode launches. Not meant to be set
  by hand.

### Rails

Four ceilings bound a run. The runtime enforces them, not the script author.

| Rail | Default | Option | Env |
| --- | --- | --- | --- |
| Agents per run | 1000 | `maxAgents` | `PI_ULTRACODE_MAX_AGENTS` |
| Items per `parallel`/`pipeline` call | 4096 | `maxBatchItems` | `PI_ULTRACODE_MAX_BATCH` |
| Wall clock per child | off | `agentTimeoutMs` | `PI_ULTRACODE_AGENT_TIMEOUT_MS` |
| Run cost, USD | off | `maxCost` | `PI_ULTRACODE_MAX_COST` |

An env value that is not a positive number stops the run before it starts
(`PI_ULTRACODE_MAX_AGENTS must be a positive whole number, got "x"`). A ceiling
someone tried to set and silently lost is worse than no ceiling. Unset leaves the
default; `PI_ULTRACODE_MAX_COST` takes decimals, the other three whole numbers.

The agent cap and the cost ceiling **throw** out of `agent()` rather than
resolving `null`, so the script stops instead of building a half result out of
nulls. Hit inside a `parallel()`/`pipeline()` batch, the batch rejects once its
siblings settle. Replayed calls count toward `maxAgents` — they are still calls
the script made — but never toward cost, since they cost nothing.

The cost ceiling is a brake, not a guarantee. It is checked before each spawn
against what the run has billed so far — money spent by children that failed
included, since a failed child still bills — so it refuses the next child rather
than refunding the current one, and a wide fan-out already in flight overshoots.

The ceiling is per run. A resume starts a fresh budget, because replayed calls
cost nothing and are not charged against it, so a chain of four resumes under a
$10 ceiling can spend $40 in total. Watch the total in `run.json`, not the
ceiling, if that matters.

The batch cap is an error at the call site, never a silent truncation, and it
reaches the script from inside a batch too:

```text
parallel() received 5000 items; the limit is 4096. Chunk the work, or raise PI_ULTRACODE_MAX_BATCH.
```

A timed-out child is an ordinary agent failure: it resolves `null` and is
journaled as failed, so a plain resume replays it as `null` and `--retry-failed`
runs it again. Raising `PI_ULTRACODE_AGENT_TIMEOUT_MS` alone does not re-run it —
the journal still serves the recorded `null`, which is why the error says so.

Hitting a rail is recoverable. The journal already holds everything paid for, so
raise the limit and resume — the error says so:

```text
run cost ceiling reached ($10.02 of $10.00 limit); raise PI_ULTRACODE_MAX_COST and resume with /ultracode <script> --resume uc_3f21a90c4b7 to keep the finished work (the ceiling is per run: a resume starts a fresh budget)
```

## Limitations (MVP)

- Resume replays results, not side effects. An agent that edited files is not
  re-run, so its edits must still be on disk for the rest of the script to see
  them.
- Scripts cannot `import` anything, and `export` is allowed only on `const meta`.
  Everything the script needs is a global or comes in through `args`.
- `meta` must be a pure literal (strings, numbers, booleans, `null`, arrays,
  objects). It is parsed, never evaluated, so it cannot run code before you
  confirm the run.
- The script transform is string-level (not a full AST), and the script runs with
  the host's privileges — isolation relies on pushing side effects into spawned
  agents.
- Schemas are enforced, not approximated, but references must be local JSON
  pointers: no remote `$ref`, no `$id`/`$anchor`. See
  [Schema validation](#schema-validation).

## License

MIT © [Mark Life Ltd](https://mark-life.com) — see [LICENSE](LICENSE).
