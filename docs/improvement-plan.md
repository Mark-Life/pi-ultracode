# pi-ultracode improvement plan

Base: source review at `4e031de` + gap analysis vs the original ultracode. Source-read only: `tsc` never ran, nothing executed, pi API claims checked against a local copy of `@earendil-works/pi-coding-agent@0.80.10` (not the pinned version). Verify before trusting any API line.

Order: bugs first, then missing load-bearing features, then customization.

---

## P0 : bugs and safety

### 1. `meta` evaluated before consent
what : `loader.ts:48` runs `new Function("return ("+literal+")")()`, called from `index.ts:132`, before the confirm dialog at `index.ts:139-152`.
why : meta literal with an IIFE executes arbitrary code before the user says yes. "Cancel" is not a boundary.
how : replace with a static literal parser: recursive descent over string/number/bool/null/array/object, reject everything else. Error text names the offender ("meta must be a literal, found CallExpression"). Files: `src/runtime/loader.ts`.
effort : S/M

### 2. Confirm fails open
what : `index.ts:95-102` does `catch { return true; }`.
why : dialog throws or is unavailable : run proceeds as approved.
how : `return false`. Tool path (`tool.ts:94-125`) has no confirm at all : add one, or document that host tool approval is the only gate.
effort : S

### 3. Concurrency cap is per-`parallel()`, not global
what : cap applied in `runBounded` via `run.ts:147-151`. Two concurrent `parallel()` calls give 2x cap. `await Promise.all(xs.map(x => agent(x)))` bypasses it entirely, and nothing in the tool description forbids that.
why : the premise is "a model writes the fan-out". The harness must be what makes it safe, not the script author. Today a script can fork-bomb `pi` processes.
how : semaphore acquire/release around spawn inside `UltracodeRun.agent` (`run.ts:98-140`). `runBounded` (`parallel.ts:21-61`) keeps ordering + failFast only.
effort : S

### 4. No path containment for `/ultracode`
what : `resolveScriptPath` (`index.ts:29-42`) accepts `../../anything.js`.
why : any file on disk runs as host-privileged JS.
how : resolve against cwd, reject escapes unless an explicit opt-in flag/env.
effort : S

### 5. `run.json` written only at the end
what : `finalize()` only (`run.ts:174-186`), and `JSON.stringify` failure is swallowed.
why : crash or kill leaves no record. Circular value / `Map` / `BigInt` in the result silently loses the artifact.
how : write on every agent settle, debounced ~1s. On stringify failure write a stub record carrying the error.
effort : S

### 6. `options.phase` is a no-op
what : `run.ts:88-96` sets `phaseTitle`; every consumer groups by `phaseIndex` (`panes.ts:71`, `panes.ts:333`, `browser.ts:66-72`). Nothing renders `phaseTitle`.
why : documented option (README:132) does nothing. Agents land under whatever phase was current.
how : resolve title : index at `agent()` time, create the phase if unknown.
effort : S

### 7. Bare `agent()` failure kills the run
what : `run.ts:129-136` rethrows; inside `parallel` the same failure becomes `null` (`parallel.ts:54`).
why : divergence from the original contract (terminal failure resolves `null`). Scripts written against the original break.
how : resolve `null` after retries. Separately: `buildSummary` must count failed/null agents so an all-failed run cannot report `completed` with `{findings: []}`.
effort : S

### 8. Prompt and system prompt go through argv
what : `agent.ts:145, 167`.
why : `E2BIG` ~256KB on macOS for fan-in prompts. Also `system: "README.md"` silently loads the file: host `resolvePromptInput` does `existsSync : readFileSync`.
how : temp file or stdin, as the bundled subagent example does (`subagent/index.ts:325-329`). Fixes both.
effort : S/M

### 9. Abort listener leak + failFast orphans
what : `agent.ts:255` adds an `abort` listener per spawn, never removed. `parallel.ts:44-53` admits in-flight children survive a failFast rejection.
why : MaxListeners warnings and retained closures past ~100 agents. Orphaned `pi` processes keep burning tokens with nothing left to kill them.
how : remove listener on normal exit. On failFast, kill in-flight children before rethrowing.
effort : S

### 10. Token totals disagree with cost
what : `agent.ts:198` sets `usage.totalTokens = input + output`, excluding cache tokens and re-summing per-turn input.
why : cost (from `cost.total`) is right, tokens inflate. Two numbers in one summary contradict.
how : use the provider total, per `subagent/index.ts:365`.
effort : S

### 11. Retries invisible, results lost when pi is busy
what : `attempt` is hardcoded 1 (`run.ts:99`); schema retry never increments. `index.ts:235` collapses the whole result to one notify line when `ctx.isIdle()` is false.
why : retries unobservable in the record; the run output survives only on disk.
how : increment `attempt` on retry. Queue the result message for next idle instead of truncating to one line.
effort : S

### 12. Command-path runs are uncancellable
what : `index.ts:159` passes `ctx.signal`, which host docs say is usually `undefined` for extension commands. So `aborted = ctx.signal?.aborted` (`index.ts:213`) is always falsy and a cancelled run records as `failed`.
why : no way to stop a 100-agent run started from `/ultracode`.
how : own `AbortController` per run, registered so `/ultracodes` (or a key) can trigger it. Fall back to `ctx.signal` when present.
effort : S/M

### 13. Silent failure modes
what : missing `agentType` file ignored (`agent.ts:141-142`); named-agent frontmatter pasted raw and its `tools:` restriction dropped (`agent.ts:76`); child with empty transcript returns `""` and marks `done` (`agent.ts:302, 316`); `runStatusIcon` has no `default` branch (`icons.ts:78-92`).
why : typos and dead agents look like success.
how : throw on missing agentType, strip frontmatter and honour `tools:`, treat empty output as failure when no schema, add the default icon branch.
effort : S

### 14. Loader string surgery
what : `matchBracket` (`loader.ts:17-34`) is quote-aware but not comment-aware. `toRunnableBody` (`loader.ts:60`) strips `/^[ \t]*export\s+/gm` blindly, mutating any prompt template-literal line starting with `export ` and turning `export default` into a syntax error.
why : confusing "not terminated" / "failed to compile" errors on legal scripts.
how : make `matchBracket` skip `//` and `/* */`. Replace only the `meta` export; make any other top-level `export` a clear documented error. Also document that scripts cannot `import` anything (`loader.ts:77-79`), which today surfaces as an opaque compile failure.
effort : S

### 15. Dead code batch
what : `onSettle` never passed (`parallel.ts:24` vs `run.ts:151`); `RenderOpts.tail` accepted-and-dropped yet still passed by `index.ts:182` and `tool.ts:38-39`; `wrapTextWithAnsi` unused (`browser.ts:19`); `meta.whenToUse` never read (`types.ts:65`); stale "no runtime dependencies" doc (`index.ts:9-10`) contradicted by the `typebox` dependency; fresh `RunTreeComponent` built every 100ms repaint (`index.ts:181-186`) defeating its own cache.
how : delete or fix, one pass.
effort : S

---

## P1 : load-bearing gaps vs the original

### 16. Journal + resume
what : append `{type:'started'|'result', key, agentId, result}` per agent call to `journal.jsonl`, flushed before the promise resolves. `resume: <runId>` re-executes the script and serves every unchanged-prefix call from the journal.
why : the highest-value item on this list. It is what makes big runs editable: kill, tweak one prompt, rerun, pay only for the changed suffix. Without it iteration cost scales with total run cost and people stop writing large workflows.
how : key = `sha256(canonicalJson({prompt, schema, model, agentType, tools, system}))`. Load prior journal into `Map<key, results[]>` multiset, serve hits until first miss, then live for everything after. Record `null` results too (the original apparently does not, and skipped agents silently re-run). Files: `src/runtime/run.ts`, `src/runtime/agent.ts`, new journal module. Depends on #17.
effort : M/L

### 17. Determinism guards
what : `Date.now`, `new Date()` argless, `Math.random` throw inside script bodies.
why : precondition for #16. Replay re-executes the script from the top and must regenerate identical keys. A timestamp in a prompt changes every key : silent cache miss. Original users already hardcode `TODAY` or route it through `args`, so the authoring style already fits.
how : add `Date` and `Math` to the AsyncFunction parameter list at `loader.ts:77` with poisoned members via Proxy. Best-effort: `globalThis.Date` stays reachable, but the threat model is accident, not evasion.
effort : S

### 18. In-loop schema repair
what : today schema is prose in the prompt (`agent.ts:149-155`), output scraped with first-fence + `lastIndexOf` (`agent.ts:98-111`), and the single retry is a full re-spawn under `--no-session` (`agent.ts:329-338`).
why : the child re-does every file read and tool call at full cost and never sees its own bad output, so it regenerates instead of repairing. Cosmetic for one-shot classifiers, expensive for the dominant pattern (do real work, then emit a verdict).
how : option (a) drop `--no-session` for schema'd agents and drive a repair turn via session resume, feeding validation errors back. Option (b) if pi can force a tool on children, replicate the original's StructuredOutput tool: schema becomes the tool input schema, validation failure returns as a failed tool result.
effort : M

### 19. Real schema validation
what : `validate.ts:33-70` supports `type`, `integer`, `enum`, `required`, `properties`, single-schema `items`, `additionalProperties:false`. Everything else silently ignored while still pasted into the prompt. Tuple `items: [...]` is worst: `typeof [] === "object"` passes the guard at `validate.ts:66` and every constraint vanishes.
why : silent ignoring is worse than rejecting : the script believes it validated.
how : Ajv, or keep the walker and hard-error on unsupported keywords.
effort : S/M

### 20. Hard rails
what : max agents per run (1000), max parallel items (4096), optional per-child wall-clock timeout, optional cost ceiling.
why : no ceiling of any kind today. Cost ceiling is easier here than upstream: pi already reports `cost.total` per child.
how : counters in `UltracodeRun`, options on `UltracodeRunOptions` (`run.ts:37`). Throw loudly at the ceiling so a later resume replays the paid-for prefix free.
effort : S

### 21. `pipeline(items, ...stages)` global
what : per-item stage composition, no inter-stage barrier, null short-circuits the item.
why : 42/165 original scripts use it; natural encoding of build : verify overlap.
how : ~20 lines once #3 lands, sharing the global semaphore. Files: `src/runtime/parallel.ts`, `loader.ts:77` globals list.
effort : S

### 22. Script sandbox (open question, see below)
what : today two `Function` calls in the host process with full `globalThis` (`loader.ts:62-82`).
why : the original's trust model is "the script text is safe to skim-approve because it cannot do anything except call `agent()`". Here every script is arbitrary host-privileged code, and README:27 / `tool.ts:71` claiming "only the ultracode globals bound" is false : only extras are added, nothing removed.
how : `node:vm` context with a minimal global set, or accept the current model and fix the README plus the consent ordering (#1). Note children are unsandboxed regardless: pi ships no sandbox and `-p`/`--mode json` never prompt, so spawned agents write files and run shell with full user permissions.
effort : M, or S if the decision is "document, do not sandbox"

---

## P2 : beyond the original

The port's advantage is being forkable. The original exposes none of this.

### 23. Plumb what already exists
`UltracodeRunOptions.concurrency` (`run.ts:37`) is implemented but no caller sets it (`index.ts:155`, `tool.ts:107`) : expose via env + option. Child flags `--mode json -p --no-session` are hardcoded (`agent.ts:131`) : allow extra flags (`--approve`, max-turns). Concurrency formula `min(16, cpus-2)` (`parallel.ts:8`) is CPU-derived for an IO-bound workload : make it a setting. Effort S.

### 24. Event stream for external UIs
`record.progress` is already mutated in place and the registry is already a module-level Map. Add an `onEvent` hook plus a JSONL event tap so a web dashboard, notifier, or CI reporter can subscribe. Clearest differentiation from the closed original. Effort S/M.

### 25. Agent middleware and custom globals
Hook to wrap `agent()` : logging, prompt rewriting, per-project preamble injection, alternate cache policy. Plus a way to inject extra script globals (`readFile`, `checkpoint`, budget object) beyond the fixed five at `loader.ts:77`. Today extending any of this means forking `run.ts` / `agent.ts`. Effort M.

### 26. `parallel` tuple mode
`parallel(tasks, { keyed: true })` returns `{value, input, index}`. Kills an observed bug class: `.filter(Boolean)` then indexing back into the source array misattributes rows. Effort S.

### 27. Cross-run content-addressed cache
Once keys exist (#16), go past the original's prefix-only rule: per-`agent()` opt-in `cache: 'content'` serves any prior hit across runs. Right for pure research fan-outs, wrong for file-editing agents : opt-in per call, never global. Effort M.

### 28. Pluggable child backend
`PI_ULTRACODE_BIN` already swaps the binary (`agent.ts:56`). Formalize an adapter of spawn args + event parser so children can be claude CLI, codex, or a raw API loop. Effort M.

### 29. Richer live progress
Consume `tool_execution_*` events (ignored today, `agent.ts:185-240`) to stream `lastToolName` and per-tool token deltas. Cosmetic, cheap once #24 lands. Effort S.

### Skip
Worktree isolation (0/165 adoption; blocker is no `node_modules` in the worktree, and prompt-level file-ownership contracts work). Nested `workflow()` (1/165). Script-side budget API (1/165 calls `remaining()`; the cost ceiling in #20 is the real value). Revisit if a saved-workflow library appears.

---

## Unresolved questions

1. Sandbox or not? Full `node:vm` isolation (#22) is real work and children stay unsandboxed anyway. Alternative: fix consent ordering, correct the README claim, done. Which?
2. Bare `agent()` failure : resolve `null` (original contract, #7) or keep throwing? Null matches the original but hides failures unless the summary counts them.
3. Resume semantics inside a `parallel` barrier: the prefix rule is defined for sequential calls, "first miss" is racy under concurrency. Set-wise matching within a barrier group is the clean rule : adopt it and document, or match whatever the original does?
4. Schema repair route: drop `--no-session` and drive a repair turn, or force a StructuredOutput tool on children? Second is better but depends on whether the pinned pi version can inject a tool into a spawned child.
5. Determinism guards land before or with resume? Shipping resume without them yields silent cache misses; shipping them alone breaks existing scripts that call `Date.now`.
6. Does `PI_ULTRACODE_CHILD=1` need scoping? It suppresses the tool but not the `/ultracode` command, and it propagates into any unrelated `pi` a child launches from bash.
7. Should the tool path get its own confirm, or is host tool approval the intended gate? Affects whether #2 is one fix or two.
8. Version pinning: the whole API surface here was checked against `pi-coding-agent@0.80.10` from another repo. Confirm the pinned version and run `tsc --noEmit` before starting.
