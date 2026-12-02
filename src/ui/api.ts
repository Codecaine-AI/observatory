/**
 * The reads and writes of the Observatory API, as Effects. Each one fails with
 * an ApiError that holds the text the page shows: the server's `error` or
 * `message`, the offline text of a dev proxy outage (`{ live: false }`), or
 * the status. Interrupting a read aborts its request.
 */
import type { StoredRecord } from "@codecaine-ai/action-log";
import {
  KERNEL_TRACE_READ_PATHS,
  type KernelTraceSessionDetail,
  type KernelTraceSessionListResponse,
} from "@codecaine-ai/agent-kernel-viewer-core";
import type {
  EngineRunListResponse,
  EngineRunResponse,
} from "@codecaine-ai/agent-kernel-viewer-read-service/wire";
import { Effect, Schema } from "effect";

import {
  ENGINE_RUNS_API_PREFIX,
  MANAGED_PROJECT_STATES,
  OBSERVATORY_HEALTH_PATH,
  OBSERVATORY_MODE,
  REGISTRY_KERNELS_PATH,
  REGISTRY_PROJECTS_PATH,
  type ManagedProjectState,
  type ManagedProjectStatus,
  type ObservatoryMode,
} from "../wire";

export {
  ARCHON_HOME_KERNEL_PREFIX,
  ENGINE_RUNS_API_PREFIX,
  type ManagedProjectState,
  type ManagedProjectStatus,
  type ObservatoryMode,
} from "../wire";

export type ActionRecord = StoredRecord;

export interface RegistryProject {
  id: string;
  name: string;
  live: boolean;
  writable: boolean;
  tracesAvailable?: boolean;
  extensionPackage: string | null;
  launchable: boolean;
  managed: ManagedProjectStatus;
  kernelRoot?: string;
  dbPath?: string;
  readApiBaseUrl?: string;
  viewerBaseUrl?: string | null;
}

/** A request that gave no usable answer. `message` is the text the page shows. */
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  message: Schema.String,
}) {}

const OBSERVATORY_API_OFFLINE_MESSAGE = "Observatory API unavailable.";
const HARNESS_OFFLINE_MESSAGE = "Harness not running.";

/**
 * The shared viewer packages append viewer-core paths such as
 * `/kernel/blobs/:hash` themselves. This prefix therefore stops before
 * `/kernel`.
 */
export function viewerApiPrefix(projectId: string): string {
  return `${REGISTRY_KERNELS_PATH}/${encodeURIComponent(projectId)}`;
}

const messageOf = (cause: unknown, fallback: string): string => (cause instanceof Error ? cause.message : fallback);

/** The text of an answer that is not OK: the server's `error` or `message`, the offline text, or null. */
const responseMessage = (response: Response, offlineMessage: string): Effect.Effect<string | null> =>
  Effect.tryPromise((): Promise<unknown> => response.json()).pipe(
    Effect.map((body) => {
      if (body === null || typeof body !== "object") return null;
      const { error, message, live } = body as { error?: unknown; message?: unknown; live?: unknown };
      if (typeof error === "string") return error;
      if (typeof message === "string") return message;
      if (live === false) return offlineMessage;
      return null;
    }),
    // A status-only error is enough for an answer that is not JSON.
    Effect.orElseSucceed(() => null),
  );

/** One JSON request. Interrupting it aborts the request. */
const requestJson = <T>(
  url: string,
  { offlineMessage = HARNESS_OFFLINE_MESSAGE, method = "GET" }: { readonly offlineMessage?: string; readonly method?: "GET" | "POST" } = {},
): Effect.Effect<T, ApiError> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: (signal) => fetch(url, { method, headers: { accept: "application/json" }, signal }),
      catch: (cause) => new ApiError({ message: messageOf(cause, "Request failed.") }),
    });
    if (!response.ok) {
      const message = yield* responseMessage(response, offlineMessage);
      return yield* new ApiError({ message: message ?? `Request failed (${response.status}).` });
    }
    return yield* Effect.tryPromise({
      try: () => response.json() as Promise<T>,
      catch: (cause) => new ApiError({ message: messageOf(cause, "The answer was not JSON.") }),
    });
  });

export const fetchRegistryProjects: Effect.Effect<ReadonlyArray<RegistryProject>, ApiError> = Effect.gen(function* () {
  const body = yield* requestJson<{ projects: RegistryProject[] } | RegistryProject[]>(REGISTRY_PROJECTS_PATH, {
    offlineMessage: OBSERVATORY_API_OFFLINE_MESSAGE,
  });
  const projects = Array.isArray(body) ? body : body.projects;
  if (!Array.isArray(projects)) return yield* new ApiError({ message: "Project registry returned an invalid project list." });
  const normalized: RegistryProject[] = [];
  for (const project of projects) {
    const next = normalizeProject(project);
    if (next === null) return yield* new ApiError({ message: "Project registry contains an invalid project." });
    normalized.push(next);
  }
  return normalized;
});

const projectAction = (projectId: string, action: "launch" | "stop"): Effect.Effect<ManagedProjectStatus, ApiError> =>
  requestJson<{ managed: unknown }>(`${REGISTRY_PROJECTS_PATH}/${encodeURIComponent(projectId)}/${action}`, {
    method: "POST",
    offlineMessage: OBSERVATORY_API_OFFLINE_MESSAGE,
  }).pipe(Effect.map((body) => normalizeManagedStatus(body.managed)));

export const launchRegistryProject = (projectId: string) => projectAction(projectId, "launch");

export const stopRegistryProject = (projectId: string) => projectAction(projectId, "stop");

export const fetchProjectLogs = (projectId: string): Effect.Effect<ReadonlyArray<string>, ApiError> =>
  requestJson<{ lines?: unknown }>(`${REGISTRY_PROJECTS_PATH}/${encodeURIComponent(projectId)}/logs`, {
    offlineMessage: OBSERVATORY_API_OFFLINE_MESSAGE,
  }).pipe(
    Effect.flatMap(({ lines }) =>
      Array.isArray(lines) && lines.every((line) => typeof line === "string")
        ? Effect.succeed(lines as ReadonlyArray<string>)
        : Effect.fail(new ApiError({ message: "Project logs returned an invalid response." })),
    ),
  );

export const fetchTraceSessions = (projectId: string): Effect.Effect<KernelTraceSessionListResponse, ApiError> =>
  requestJson<KernelTraceSessionListResponse>(`${viewerApiPrefix(projectId)}${KERNEL_TRACE_READ_PATHS.listTraceSessions}`);

export const fetchTraceSessionDetail = (projectId: string, sessionId: string): Effect.Effect<KernelTraceSessionDetail, ApiError> =>
  requestJson<KernelTraceSessionDetail>(`${viewerApiPrefix(projectId)}${KERNEL_TRACE_READ_PATHS.traceSessionDetail(sessionId)}`);

/**
 * The mode from GET /api/health. The UI reads the /api alias of /health,
 * because the services-01 proxy sends only /api/* and /registry/* to the API.
 * An answer with no known mode, such as an older API, counts as local. An
 * answer that is not OK, or not JSON, fails.
 */
export const fetchObservatoryMode: Effect.Effect<ObservatoryMode, ApiError> = Effect.gen(function* () {
  const response = yield* Effect.tryPromise({
    try: (signal) => fetch(OBSERVATORY_HEALTH_PATH, { headers: { accept: "application/json" }, signal }),
    catch: (cause) => new ApiError({ message: messageOf(cause, "Request failed.") }),
  });
  if (!response.ok) {
    // Startup only needs the status. Body cleanup must not delay its retry.
    void response.body?.cancel().catch(() => {});
    return yield* new ApiError({ message: `Request failed (${response.status}).` });
  }
  const body = yield* Effect.tryPromise({
    try: (): Promise<{ mode?: unknown }> => response.json(),
    catch: (cause) => new ApiError({ message: messageOf(cause, "The answer was not JSON.") }),
  });
  return body.mode === OBSERVATORY_MODE.server ? OBSERVATORY_MODE.server : OBSERVATORY_MODE.local;
});

/** The engine runs of the Archon home, newest first. */
export const fetchEngineRuns: Effect.Effect<EngineRunListResponse, ApiError> = requestJson<EngineRunListResponse>(
  `${ENGINE_RUNS_API_PREFIX}/engine-runs`,
  { offlineMessage: OBSERVATORY_API_OFFLINE_MESSAGE },
);

/** One engine run as a span tree (wire form: times are ISO strings). */
export const fetchEngineRun = (engine: string, runId: string): Effect.Effect<EngineRunResponse, ApiError> =>
  requestJson<EngineRunResponse>(`${ENGINE_RUNS_API_PREFIX}/engine-runs/${encodeURIComponent(engine)}/${encodeURIComponent(runId)}`, {
    offlineMessage: OBSERVATORY_API_OFFLINE_MESSAGE,
  });

export interface ActionFilter {
  readonly thread?: string | undefined;
  readonly target?: string | undefined;
}

/** Reads the machine's shared action log through GET /api/actions, oldest record first. */
export const fetchActions = (filter: ActionFilter): Effect.Effect<{ path: string; records: ActionRecord[] }, ApiError> => {
  const params = new URLSearchParams();
  if (filter.thread) params.set("thread", filter.thread);
  if (filter.target) params.set("target", filter.target);
  const query = params.toString();
  return requestJson<{ path: string; records: ActionRecord[] }>(`/api/actions${query ? `?${query}` : ""}`, {
    offlineMessage: OBSERVATORY_API_OFFLINE_MESSAGE,
  });
};

function normalizeProject(value: unknown): RegistryProject | null {
  if (!value || typeof value !== "object") return null;
  const project = value as RegistryProject;
  if (typeof project.id !== "string" || typeof project.name !== "string") return null;
  return {
    ...project,
    live: project.live === true,
    writable: project.writable === true,
    tracesAvailable: project.tracesAvailable !== false,
    launchable: project.launchable === true,
    managed: normalizeManagedStatus(project.managed),
    extensionPackage: typeof project.extensionPackage === "string" ? project.extensionPackage : null,
  };
}

const MANAGED_STATES = new Set<string>(MANAGED_PROJECT_STATES);

function normalizeManagedStatus(value: unknown): ManagedProjectStatus {
  if (!value || typeof value !== "object") return { state: "idle" };
  const candidate = value as Partial<Record<keyof ManagedProjectStatus, unknown>>;
  const state = typeof candidate.state === "string" && MANAGED_STATES.has(candidate.state) ? (candidate.state as ManagedProjectState) : "idle";
  return {
    state,
    ...(typeof candidate.pid === "number" ? { pid: candidate.pid } : {}),
    ...(typeof candidate.exitCode === "number" ? { exitCode: candidate.exitCode } : {}),
    ...(typeof candidate.startedAt === "string" ? { startedAt: candidate.startedAt } : {}),
  };
}
