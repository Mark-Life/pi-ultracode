/**
 * Rails — the hard ceilings a run is held to, and the bookkeeping of the ones it
 * has already hit: agents per run, items per batch, wall clock per child, run
 * cost.
 *
 * All but the timeout throw out of the call — out of an enclosing batch too,
 * which would otherwise swallow them into a `null` slot — instead of resolving
 * `null`. A child out of time is just another failed agent.
 *
 * `UltracodeRun` owns one of these and asks it questions: may another agent
 * start, is this batch too big, did anything breach inside that batch. The
 * timeout is the exception it enforces itself, since the timer belongs to the
 * child.
 */

/** Ceiling defaults. Wall clock and cost are off unless asked for. */
const DEFAULT_MAX_AGENTS = 1000;
const DEFAULT_MAX_BATCH_ITEMS = 4096;

/**
 * A breached ceiling, or a call the runtime refuses outright. Thrown out of
 * `agent()`/`parallel()`/`pipeline()` instead of resolving `null`, so the script
 * stops rather than quietly building a half result out of nulls.
 */
export class RailError extends Error {}

/** The ceilings a caller may set. Each falls back when missing or not positive. */
export interface RailLimits {
  /** agent() calls allowed in this run, replays included. Default 1000. */
  maxAgents?: number;
  /** Items one `parallel()`/`pipeline()` call may take. Default 4096. */
  maxBatchItems?: number;
  /** Wall clock one child gets once it holds a permit. Off by default. */
  agentTimeoutMs?: number;
  /** USD the run may accumulate before the next spawn is refused. Off by default. */
  maxCost?: number;
}

export interface RailsOptions extends RailLimits {
  runId: string;
  /** Sink for human-readable progress lines. */
  emit: (line: string) => void;
}

/** A ceiling value, falling back when it is missing or not a positive number. */
const limit = (value: number | undefined, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;

/** Same, for the ceilings that are off unless set. */
const optionalLimit = (value: number | undefined): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

export class Rails {
  readonly agentTimeoutMs?: number;
  private readonly runId: string;
  private readonly emit: (line: string) => void;
  private readonly maxAgents: number;
  private readonly maxBatchItems: number;
  private readonly maxCost?: number;
  /** Rail errors raised so far. A batch rethrows the ones raised inside it. */
  private readonly breaches: RailError[] = [];
  /** First ceiling the run cannot come back from; later agent() calls refuse too. */
  private ceilingBreach?: RailError;

  constructor(opts: RailsOptions) {
    this.runId = opts.runId;
    this.emit = opts.emit;
    this.maxAgents = limit(opts.maxAgents, DEFAULT_MAX_AGENTS);
    this.maxBatchItems = limit(opts.maxBatchItems, DEFAULT_MAX_BATCH_ITEMS);
    this.agentTimeoutMs = optionalLimit(opts.agentTimeoutMs);
    this.maxCost = optionalLimit(opts.maxCost);
  }

  /** How to keep what this run already paid for once a ceiling is raised. */
  private resumeHint = (envVar: string): string =>
    `raise ${envVar} and resume with /ultracode <script> --resume ${this.runId} ` +
    "to keep the finished work";

  /**
   * Remember the rail error before throwing it. `parallel()`/`pipeline()` turn a
   * thrown task into a `null` slot, so without this a rail hit inside a batch
   * would leave the script running on nulls.
   *
   * `stopsRun` marks a ceiling the run cannot come back from: every later
   * `agent()` refuses too. A call the runtime simply will not take — an
   * oversized batch, bad arguments, an unenforceable schema — fails only itself.
   */
  breach = (message: string, stopsRun = true): never => {
    const error = new RailError(message);
    this.breaches.push(error);
    if (stopsRun) this.ceilingBreach ??= error;
    throw error;
  };

  /** Count of rail errors raised so far, taken before a batch starts. */
  mark = (): number => this.breaches.length;

  /** Whether anything breached since `mark`. */
  raisedSince = (mark: number): boolean => this.breaches.length > mark;

  /**
   * Rethrow a rail error this batch swallowed, once it has settled. Errors
   * raised before the batch started stay where they were thrown, so a batch that
   * breached nothing keeps the results it computed.
   */
  rethrowBreach = <T>(results: T, raisedBefore: number): T => {
    const swallowed = this.breaches[raisedBefore];
    if (swallowed) throw swallowed;
    return results;
  };

  /**
   * Refuse the call when the run is already over a ceiling; the first breach
   * said so out loud. Raised again rather than rethrown, so a batch the call
   * sits in reports it instead of handing the script another `null`.
   */
  assertRunnable = (): void => {
    if (this.ceilingBreach) this.breach(this.ceilingBreach.message);
  };

  /** Refuse the next spawn once the run has already made its allowance of calls. */
  assertAgentCap = (agentSeq: number): void => {
    // Replayed calls count here too: they are still calls the script made.
    if (agentSeq < this.maxAgents) return;
    const message =
      `run agent ceiling reached (${this.maxAgents} agents in ${this.runId}); ` +
      this.resumeHint("PI_ULTRACODE_MAX_AGENTS");
    this.emit(`  ✗ ${message}`);
    this.breach(message);
  };

  /** Refuse the next spawn once the run has already spent the budget. */
  assertCostBudget = (totalCost: number): void => {
    if (this.maxCost === undefined || totalCost < this.maxCost) return;
    // A sub-dollar ceiling is unreadable at cent precision.
    const digits = this.maxCost < 1 ? 4 : 2;
    this.breach(
      `run cost ceiling reached ($${totalCost.toFixed(digits)} of ` +
        `$${this.maxCost.toFixed(digits)} limit); ${this.resumeHint("PI_ULTRACODE_MAX_COST")} ` +
        "(the ceiling is per run: a resume starts a fresh budget)",
    );
  };

  assertBatchSize = (fn: "parallel" | "pipeline", count: number): void => {
    if (count <= this.maxBatchItems) return;
    // Not a ceiling the run is stuck behind: this one call is too big.
    this.breach(
      `${fn}() received ${count} items; the limit is ${this.maxBatchItems}. ` +
        "Chunk the work, or raise PI_ULTRACODE_MAX_BATCH.",
      false,
    );
  };
}
