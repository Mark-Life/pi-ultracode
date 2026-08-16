/**
 * Determinism guards for ultracode script bodies.
 *
 * A resumed run must take the same path as the run it resumes, so the two
 * globals a script reaches for by reflex — `Date` and `Math` — are passed into
 * the body as parameters that shadow them. Both are proxies over the host's own
 * objects: the clock and randomness readers (`new Date()`, `Date()`,
 * `Date.now()`, `Math.random()`) throw with advice, every other static still
 * works, and every write is refused so a script cannot patch the host's `Date`
 * for the whole pi process.
 *
 * This is best effort — `globalThis.Date`, `crypto.randomUUID()`,
 * `performance.now()` and `process.hrtime()` all stay reachable, and the threat
 * model is accident, not evasion.
 */

const CLOCK_ADVICE = "Pass a timestamp in through args, or stamp the result after the run.";
const DICE_ADVICE = "Pass a seed, or the values themselves, in through args.";

const nondeterministic = (call: string, advice: string): Error =>
  new Error(
    `${call} is not available inside an ultracode script: a resumed run must replay identically. ${advice}`,
  );

/**
 * Traps that refuse every write. The proxy targets are the host's own `Date`
 * and `Math`, so an unguarded write would patch them for the whole pi process.
 */
const refuseWrites = (name: string) => {
  const refuse = (): never => {
    throw new Error(
      `${name} cannot be patched inside an ultracode script: the binding wraps the host's ${name}. ` +
        "Pass the value in through args.",
    );
  };
  return {
    set: refuse,
    defineProperty: refuse,
    deleteProperty: refuse,
    preventExtensions: refuse,
    setPrototypeOf: refuse,
  };
};

/** `Date` with the clock readers removed; every other static still works. */
export const guardedDate: DateConstructor = new Proxy(Date, {
  ...refuseWrites("Date"),
  construct: (target, argArray, newTarget) => {
    if (argArray.length === 0) throw nondeterministic("new Date()", CLOCK_ADVICE);
    return Reflect.construct(target, argArray, newTarget);
  },
  apply: () => {
    throw nondeterministic("Date()", CLOCK_ADVICE);
  },
  get: (target, prop, receiver) => {
    if (prop === "now") {
      return () => {
        throw nondeterministic("Date.now()", CLOCK_ADVICE);
      };
    }
    return Reflect.get(target, prop, receiver);
  },
});

/** `Math` without `random`. */
export const guardedMath: Math = new Proxy(Math, {
  ...refuseWrites("Math"),
  get: (target, prop, receiver) => {
    if (prop === "random") {
      return () => {
        throw nondeterministic("Math.random()", DICE_ADVICE);
      };
    }
    return Reflect.get(target, prop, receiver);
  },
});
