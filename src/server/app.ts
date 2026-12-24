import { ConfigProvider, Effect } from "effect";
import { Elysia } from "elysia";

import { createKernelTraceReadApi } from "@codecaine-ai/agent-kernel/read-api";

import {
  OBSERVATORY_HEALTH_PATH,
  OBSERVATORY_MODE,
  REGISTRY_KERNELS_PATH,
  REGISTRY_PROJECTS_PATH,
  type ObservatoryMode,
} from "../wire";
import { readActions } from "./actions";
import { gzipJson } from "./compress";
import { ProjectDatabaseManager } from "./database";
import {
  ArchonKernelDatabase,
  createEngineRunPlugins,
  type EngineRunSettings,
} from "./engine-runs";
import {
  LivenessMonitor,
  type FetchLike,
  type LivenessMonitorOptions,
} from "./liveness";
import {
  type LauncherError,
  ProjectLauncher,
  type ProjectLauncherOptions,
} from "./launcher";
import { optionalReadService } from "./optional-read-service";
import { proxyKernelRequest } from "./proxy";
import type { LoadedRegistry } from "./registry";
import { runPromise } from "./run";

// CreateObservatoryAppOptions stays a TypeScript type: FetchLike is a function type.
interface CreateObservatoryAppOptions {
  fetch?: FetchLike;
  liveness?: Omit<LivenessMonitorOptions, "fetch">;
  launcher?: ProjectLauncherOptions;
  startLiveness?: boolean;
  autoLaunch?: boolean;
  /** Serve the engine runs of an Archon home. Omit to serve none. */
  engineRuns?: EngineRunSettings;
  /**
   * `server` serves only /health, the engine run routes, the home's kernel
   * routes, the Session routes, and an empty project list. It ignores the
   * registry, and starts no liveness poll and no launch. Default `local`.
   */
  mode?: ObservatoryMode;
  /** Where route Effects read their Config, such as CODECAINE_ACTION_LOG. Default: the process environment. */
  configProvider?: ConfigProvider.ConfigProvider;
}

export interface ObservatoryApp {
  app: {
    handle(request: Request): Promise<Response>;
    listen(options: { hostname: string; port: number }): unknown;
    stop(): Promise<unknown>;
  };
  liveness: LivenessMonitor;
  launcher: ProjectLauncher;
  databases: ProjectDatabaseManager;
  close(): Promise<void>;
}

/**
 * Kernel paths whose mutations are gated on the registry `writable` flag.
 *
 * `catalog/**` covers prompt saves, annotation CRUD, and edit-session
 * creation (`catalog/agents/:name/edit-sessions`). `prompt-edit-sessions/**`
 * covers driving an existing session (requests, accept/reject/undo). Reads —
 * including the session SSE stream — stay available for any live project.
 */
function isWriteGatedKernelPath(path: string): boolean {
  return (
    path.startsWith("catalog/")
    || path === "prompt-edit-sessions"
    || path.startsWith("prompt-edit-sessions/")
  );
}

export function createObservatoryApp(
  registry: LoadedRegistry,
  options: CreateObservatoryAppOptions = {},
): ObservatoryApp {
  const mode = options.mode ?? OBSERVATORY_MODE.local;
  const server = mode === OBSERVATORY_MODE.server;
  // Server mode never reads a project, so no route, probe or launch can reach one.
  if (server) registry = { ...registry, projects: [] };
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const configProvider = options.configProvider;
  const withConfig = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    configProvider ? Effect.provideService(effect, ConfigProvider.ConfigProvider, configProvider) : effect;
  const databases = new ProjectDatabaseManager();
  const liveness = new LivenessMonitor(registry.projects, {
    ...options.liveness,
    fetch: fetchImpl,
  });
  const launcher = new ProjectLauncher(registry, liveness, options.launcher);
  const projectById = new Map(
    registry.projects.map((project) => [project.id, project]),
  );

  // The UI picks its shell from `mode`: the sidebar shell in server mode, ProjectSidebar in local mode.
  // It reads /api/health, because the services-01 proxy sends only /api/* and /registry/* to the API.
  const health = () => ({ status: "ok", mode, projects: registry.projects.length });
  // Server mode answers other machines through a proxy that compresses nothing, and a run tree is megabytes of JSON.
  // Local mode answers on loopback only, so it stays plain. The hook covers the routes added after it.
  const root = new Elysia();
  if (server) root.mapResponse(gzipJson);
  let app = root.get("/health", health).get(OBSERVATORY_HEALTH_PATH, health);

  const archonKernel = options.engineRuns
    ? new ArchonKernelDatabase(options.engineRuns.archonHome)
    : null;
  if (options.engineRuns && archonKernel) {
    const { engineRuns, kernelApi, sessions } = createEngineRunPlugins(
      options.engineRuns,
      archonKernel,
      mode,
    );
    app = app
      .use(engineRuns as unknown as Elysia)
      .use(kernelApi as unknown as Elysia);
    if (sessions) app = app.use(sessions as unknown as Elysia);
  }

  if (server) {
    app.get(REGISTRY_PROJECTS_PATH, () => ({ projects: [] }));
  } else {
    for (const project of registry.projects) {
      const traceApi = createKernelTraceReadApi(
        optionalReadService(() => databases.getService(project)),
        { prefix: `${REGISTRY_KERNELS_PATH}/${project.id}/kernel` },
      );
      app = app.use(traceApi as unknown as Elysia);
    }

    // The Elysia handlers are the HTTP edge: each one runs its Effect through the runner.
    // A LauncherError answers with its status; any other failure rejects, and Elysia answers 500.
    app
      .get("/api/actions", ({ request, set }) =>
        runPromise(
          withConfig(readActions(new URL(request.url).searchParams)).pipe(
            Effect.catchTag("ActionsQueryError", (error) =>
              Effect.sync(() => {
                set.status = 400;
                return { error: error.message };
              }),
            ),
          ),
        ),
      )
      .get(REGISTRY_PROJECTS_PATH, () =>
        runPromise(
          liveness.probeAllEffect().pipe(
            Effect.map((states) => ({
              projects: registry.projects.map((project) => {
                const state = states.get(project.id) ?? liveness.state(project.id);
                return {
                  id: project.id,
                  name: project.name,
                  kernelId: project.kernelId,
                  live: state.live,
                  checkedAt: state.checkedAt,
                  writable: project.writable,
                  tracesAvailable: databases.hasDatabase(project),
                  readApiBaseUrl: project.readApiBaseUrl,
                  viewerBaseUrl: project.viewerBaseUrl,
                  extensionPackage: project.extensionPackage,
                  launchable: project.launchCommand !== null,
                  managed: launcher.status(project.id),
                };
              }),
            })),
          ),
        ),
      )
      .post(`${REGISTRY_PROJECTS_PATH}/:id/launch`, ({ params, set }) =>
        runPromise(
          launcher.startEffect(params.id).pipe(
            Effect.map((managed) => {
              set.status = 202;
              return { managed };
            }),
            Effect.catchTag("LauncherError", (error) => Effect.sync(() => launcherErrorResponse(error, set))),
          ),
        ),
      )
      .post(`${REGISTRY_PROJECTS_PATH}/:id/stop`, ({ params, set }) =>
        runPromise(
          launcher.stopEffect(params.id).pipe(
            Effect.map((managed) => ({ managed })),
            Effect.catchTag("LauncherError", (error) => Effect.sync(() => launcherErrorResponse(error, set))),
          ),
        ),
      )
      .get(`${REGISTRY_PROJECTS_PATH}/:id/logs`, ({ params, set }) =>
        runPromise(
          launcher.logsEffect(params.id).pipe(
            Effect.catchTag("LauncherError", (error) => Effect.sync(() => launcherErrorResponse(error, set))),
          ),
        ),
      )
      .all(
        `${REGISTRY_KERNELS_PATH}/:id/kernel/*`,
        ({ params, request, set }) =>
          runPromise(
            Effect.gen(function* () {
              const project = projectById.get(params.id);
              if (!project) {
                set.status = 404;
                return { error: `Registry project ${params.id} not found` };
              }
              const method = request.method.toUpperCase();
              if (
                isWriteGatedKernelPath(params["*"]) &&
                method !== "GET" &&
                method !== "HEAD" &&
                !project.writable
              ) {
                set.status = 403;
                return { error: "Project catalog is read-only" };
              }
              const { live } = yield* liveness.probeEffect(project);
              if (!live) {
                set.status = 503;
                return { live: false };
              }
              return yield* proxyKernelRequest(request, project, params["*"], fetchImpl).pipe(
                Effect.catchTag("ForeignFailure", () =>
                  Effect.sync(() => {
                    liveness.markOffline(project.id);
                    set.status = 503;
                    return { live: false };
                  }),
                ),
              );
            }),
          ),
      );
  }

  if (!server && (options.startLiveness ?? true)) liveness.start();
  if (!server && (options.autoLaunch ?? true)) launcher.autoLaunch();

  return {
    app,
    liveness,
    launcher,
    databases,
    close() {
      liveness.stop();
      return launcher.stopAll().then(() => {
        databases.close();
        archonKernel?.close();
      });
    },
  };
}

function launcherErrorResponse(
  error: LauncherError,
  set: { status?: number | string },
): { error: string } {
  set.status =
    error.code === "unknown_project"
      ? 404
      : error.code === "no_launch_command"
        ? 400
        : 409;
  return { error: error.message };
}
