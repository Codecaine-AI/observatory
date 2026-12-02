/**
 * The one runner of the process entry points (the API server and the dev
 * script): BunRuntime.runMain, with the program's scope closed before exit.
 *
 * - A failure prints its message once, to stderr, and exits 1.
 * - A stop by signal (an interruption) runs every finalizer and exits with
 *   `interruptExitCode`.
 * - A program that succeeds with a number exits with that code; any other
 *   success exits 0.
 */
import { BunRuntime } from "@effect/platform-bun";
import { Cause, Console, Effect, Exit, type Scope } from "effect";

import { ForeignFailure } from "./server/run";

/** The text a failure prints: the message of a typed error, the original error of a foreign one. */
function failureText(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  if (error instanceof ForeignFailure) return String(error.cause);
  return error instanceof Error && error.message !== "" ? error.message : Cause.pretty(cause);
}

export function runMain<A, E>(
  program: Effect.Effect<A, E, Scope.Scope>,
  { interruptExitCode = 0 }: { interruptExitCode?: number } = {},
): void {
  BunRuntime.runMain(
    Effect.scoped(program).pipe(
      Effect.tapCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : Console.error(failureText(cause)))),
    ),
    {
      disableErrorReporting: true,
      teardown: (exit, onExit) => {
        if (Exit.isSuccess(exit)) onExit(typeof exit.value === "number" ? exit.value : 0);
        else onExit(Cause.hasInterruptsOnly(exit.cause) ? interruptExitCode : 1);
      },
    },
  );
}
