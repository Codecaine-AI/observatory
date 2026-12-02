/**
 * The one runner of the API's Promise facades. The launcher, the liveness
 * monitor, the registry loader, the proxy and the routes keep their Promise
 * API for the Elysia handlers, the hosts and the tests. Each of those methods
 * runs its Effect here, and only here. The process entry runs under runMain
 * (index.ts).
 *
 * The runner translates a failure once, into the rejection the Promise API has
 * always given:
 *
 * - A typed error of this package rejects as itself, so `instanceof` checks
 *   still match.
 * - A `ForeignFailure` (a rejection or throw of code outside this package,
 *   such as fetch, Bun.spawn or bun:sqlite) rejects with the original error.
 * - A run whose signal aborts rejects with the reason of the signal.
 */
import { Cause, Data, Effect, Exit, type Fiber, Scheduler } from "effect";

/**
 * Fiber steps run on microtasks, not on timers. The launcher's start, stop
 * and exit races were proven at Promise granularity (and under fake timers in
 * the tests), so its fibers must interleave with Promise callbacks as the
 * async code did. No runner step here is CPU-heavy, so nothing needs to yield
 * to the event loop.
 */
const scheduler = new Scheduler.MixedScheduler("sync");

/**
 * A failure of code outside the package: a rejected fetch, a spawn error, a
 * SQLite error. `source` names the call. The runner rejects with `cause`.
 */
export class ForeignFailure extends Data.TaggedError("ForeignFailure")<{
  readonly source: string;
  readonly cause: unknown;
}> {}

/** Wraps a rejection or throw of `source` as a typed failure. */
export const foreign = (source: string) => (cause: unknown) => new ForeignFailure({ source, cause });

/** The rejection the Promise API gives for a failure. */
const rejectionOf = (error: unknown): unknown => (error instanceof ForeignFailure ? error.cause : error);

/** Runs one effect to its end. An abort of `signal` interrupts it. */
export function runPromise<A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal | null): Promise<A> {
  return Effect.runPromiseExit(effect, signal ? { signal, scheduler } : { scheduler }).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value;
    if (signal?.aborted && Cause.hasInterruptsOnly(exit.cause)) return Promise.reject(signal.reason);
    return Promise.reject(rejectionOf(Cause.squash(exit.cause)));
  });
}

/** Runs one synchronous step and throws its failure as the Promise API would reject. */
export function runSync<A, E>(effect: Effect.Effect<A, E>): A {
  // runSync throws a typed error, and the defect of a die, as itself: a foreign error becomes that defect.
  return Effect.runSync(
    Effect.catchIf(
      effect,
      (error): error is Extract<E, ForeignFailure> => error instanceof ForeignFailure,
      (failure) => Effect.die(failure.cause),
    ),
  );
}

/** Starts a background effect, such as a poll, that a later `interrupt` stops. */
export function runBackground<A, E>(effect: Effect.Effect<A, E>): Fiber.Fiber<A, E> {
  return Effect.runFork(effect, { scheduler });
}
