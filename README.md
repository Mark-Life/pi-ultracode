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
bound. Each `agent()` call spawns an isolated `pi --mode json -p --no-session`
subprocess, streams its JSON event log, and returns the final answer (parsed +
schema-validated when a schema is given). The script is **not** sandboxed: it runs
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
/ultracode <path> [jsonArgs]   Run an ultracode script
/ultracodes                    Browse runs (live + recorded)
/ultracodes cancel [runId]     Stop a live run
```

`<path>` resolves against the cwd and `.pi/ultracode/`. A path that escapes the
working directory is refused unless `PI_ULTRACODE_ALLOW_OUTSIDE=1` is set.
Trailing JSON is parsed and exposed to the script as the `args` global.

A run started from `/ultracode` is cancellable three ways: `/ultracodes cancel`,
the `ctrl+shift+u` shortcut, or `c` in the `/ultracodes` overlay. Cancelling kills
in-flight children.

```text
/ultracode examples/smoke.ultracode.js
/ultracode examples/bug-sweep.ultracode.js {"areas":["api","auth"]}
```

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
| `agent` | `(prompt, options?) => Promise<result>` | Spawns one child agent. Returns parsed object when `options.schema` is set, else the final text. Resolves `null` when the child fails after retries — it does not throw. |
| `parallel` | `(tasks: Array<() => Promise<T>>) => Promise<Array<T \| null>>` | A thrown task yields `null` (so `.filter(Boolean)` works). Concurrency is capped run-wide, not per call. |
| `phase` | `(title) => void` | Marks a phase boundary in the progress timeline. |
| `log` | `(message) => void` | Appends a status line. |
| `args` | `unknown` | The trailing JSON passed to `/ultracode`. |

### `agent` options

| Option | Type | Meaning |
| --- | --- | --- |
| `label` | `string` | Progress label, e.g. `review:auth`. |
| `phase` | `string` | Phase grouping (defaults to current phase). |
| `schema` | JSON Schema | Forces JSON output; parsed + validated, one corrective retry on failure. |
| `model` | `string` | `pi --model` pattern. Defaults to Pi's default model. |
| `effort` | `off`…`xhigh` | Mapped to `pi --thinking`. |
| `tools` | `string[]` | `undefined` = default toolset; `[]` = `--no-tools`; non-empty = `--tools a,b`. |
| `system` | `string` | Extra system prompt for the child. |
| `agentType` | `string` | Named agent from `.pi/agents/<name>.md` or `~/.pi/agent/agents/<name>.md`, used as system prompt. |
| `cwd` | `string` | Working directory for the child. |

## Artifacts

Each run is recorded under `.pi/ultracode/runs/uc_<id>/`:

- `run.json` — run record (status, phases, per-agent progress, token/cost totals, result).
- `script.js` — a copy of the script that ran.

## Environment variables

- `PI_ULTRACODE_NO_CONFIRM=1` — skip the `/ultracode` pre-run confirmation prompt. The
  prompt fails closed: a host with no confirm dialog refuses the run until this is set.
- `PI_ULTRACODE_ALLOW_OUTSIDE=1` — allow `/ultracode` to run a script from outside the
  working directory. Off by default, symlinks included.
- `PI_ULTRACODE_BIN=<path>` — override the `pi` binary used to spawn child agents.
- `PI_ULTRACODE_CHILD=1` — set automatically on spawned child agents; suppresses the
  `Ultracode` tool inside them to prevent recursive ultracode launches. Not meant to be set
  by hand.

## Limitations (MVP)

- No resume / cached child results yet — a stopped run restarts from scratch.
- Scripts cannot `import` anything, and `export` is allowed only on `const meta`.
  Everything the script needs is a global or comes in through `args`.
- `meta` must be a pure literal (strings, numbers, booleans, `null`, arrays,
  objects). It is parsed, never evaluated, so it cannot run code before you
  confirm the run.
- The script transform is string-level (not a full AST), and the script runs with
  the host's privileges — isolation relies on pushing side effects into spawned
  agents.
- Schema validation covers a practical JSON-Schema subset (object/array/string/
  number/integer/boolean/null, `required`, `properties`, `items`, `enum`,
  `additionalProperties: false`).

## License

MIT © [Mark Life Ltd](https://mark-life.com) — see [LICENSE](LICENSE).
