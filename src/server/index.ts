import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { Config, Console, Effect, Option } from "effect";

import { apiPortConfig } from "../api-port";
import { runMain } from "../run-main";
import { createObservatoryApp } from "./app";
import {
  engineRunSettingsConfig,
  observatoryModeConfig,
  serverModeNeedsGateway,
} from "./engine-runs";
import { loadRegistryEffect, type LoadedRegistry } from "./registry";
import { foreign } from "./run";

const program = Effect.gen(function* () {
  const mode = yield* observatoryModeConfig;
  const port = Number(yield* apiPortConfig);
  const explicitRegistryPath = yield* Config.String("OBSERVATORY_REGISTRY_PATH").pipe(Config.option);
  const registryPath = resolve(Option.getOrElse(explicitRegistryPath, () => "registry.json"));
  const engineRuns = yield* engineRunSettingsConfig;
  if (mode === "server" && !engineRuns.gateway) {
    return yield* serverModeNeedsGateway();
  }
  // Server mode reads no registry, so a registry.json on the host launches nothing.
  // A fresh clone has no machine-local registry.json yet: start with no projects instead of exiting.
  // Only the implicit default path may be absent. An explicit OBSERVATORY_REGISTRY_PATH that is missing stays a start error.
  const registryMissing =
    mode !== "server" && Option.isNone(explicitRegistryPath) && !(yield* Effect.sync(() => existsSync(registryPath)));
  if (registryMissing) {
    yield* Console.log(`No registry at ${registryPath}: starting with no projects (copy registry.example.json to add some)`);
  }
  const registry: LoadedRegistry =
    mode === "server" || registryMissing
      ? { path: registryPath, directory: resolve("."), registryVersion: 1, projects: [] }
      : yield* loadRegistryEffect(registryPath);

  // A stop by signal closes the app (liveness poll, launched harnesses, databases), then stops the listener.
  yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const observatory = createObservatoryApp(registry, { engineRuns, mode });
        observatory.app.listen({ hostname: "127.0.0.1", port });
        return observatory;
      },
      catch: foreign("start the API"),
    }),
    (observatory) =>
      Effect.promise(async () => {
        await observatory.close();
        await observatory.app.stop();
      }),
  );

  yield* Console.log(`Observatory API listening on http://127.0.0.1:${port}`);
  yield* Console.log(`Mode: ${mode}`);
  yield* Console.log(mode === "server" ? "Registry: none (server mode)" : `Registry: ${registry.path}`);
  yield* Console.log(
    mode === "server"
      ? `Runs: ClickHouse. Kernel spans: ${engineRuns.archonHome}`
      : `Archon home: ${engineRuns.archonHome}`,
  );
  yield* Console.log(
    `Gateway calls: ${engineRuns.gateway ? `read from ${engineRuns.gateway.url}` : "off (TRACES_SQL_PASSWORD is not set)"}`,
  );
  if (engineRuns.gateway) {
    yield* Console.log(`Call block cache: ${Math.round((engineRuns.blockCacheBytes ?? 0) / 1024 / 1024)} MiB`);
  }
  return yield* Effect.never;
});

runMain(program);
