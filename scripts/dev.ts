import { resolve } from "node:path";

import { Config, Console, Effect } from "effect";

import { apiPortConfig } from "../src/api-port";
import { runMain } from "../src/run-main";
import { foreign } from "../src/server/run";

const repoRoot = resolve(import.meta.dir, "..");

/** Starts `bun run <script>` with output inherited; the scope's close stops it and waits for it to exit. */
const startScript = (script: string, env: Record<string, string | undefined>) =>
  Effect.acquireRelease(
    Effect.try({
      try: () =>
        Bun.spawn(["bun", "run", script], {
          cwd: repoRoot,
          env,
          stdout: "inherit",
          stderr: "inherit",
        }),
      catch: foreign(`bun run ${script}`),
    }),
    (child) =>
      Effect.promise(() => {
        child.kill();
        return child.exited;
      }),
  );

const exited = (child: Bun.Subprocess) =>
  Effect.tryPromise({ try: () => child.exited, catch: foreign("child.exited") });

/** Runs the API and the UI until either exits, then stops the other. The exit code is the first child's. */
const program = Effect.gen(function* () {
  const apiPort = yield* apiPortConfig;
  const uiPort = yield* Config.String("FRONTEND_PORT").pipe(Config.withDefault("4891"));
  const api = yield* startScript("api", { ...Bun.env, PORT: apiPort });
  const ui = yield* startScript("ui", {
    ...Bun.env,
    FRONTEND_PORT: uiPort,
    API_TARGET: `http://127.0.0.1:${apiPort}`,
  });

  yield* Console.log("\nObservatory");
  yield* Console.log(`  UI:  http://127.0.0.1:${uiPort}`);
  yield* Console.log(`  API: http://127.0.0.1:${apiPort}/registry/projects\n`);

  return yield* Effect.raceFirst(exited(api), exited(ui));
});

// Ctrl+C stops both children and exits 130, as the shell reports an interrupted command.
runMain(program, { interruptExitCode: 130 });
