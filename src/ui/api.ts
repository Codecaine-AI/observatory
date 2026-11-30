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

import {
  OBSERVATORY_HEALTH_PATH,
  OBSERVATORY_MODE,
  REGISTRY_KERNELS_PATH,
  REGISTRY_PROJECTS_PATH,
  type ObservatoryMode,
} from "../wire";

export type { ObservatoryMode } from "../wire";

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

export type ManagedProjectState =
  | "idle"
  | "starting"
  | "running"
  | "stopped"
  | "exited"
  | "failed";

export interface ManagedProjectStatus {
  state: ManagedProjectState;
  pid?: number;
  exitCode?: number;
  startedAt?: string;
}

interface RegistryProjectsResponse {
  projects: RegistryProject[];
}

const OBSERVATORY_API_OFFLINE_MESSAGE = "Observatory API unavailable.";

/**
 * The shared viewer packages append viewer-core paths such as
 * `/kernel/blobs/:hash` themselves. This prefix therefore stops before
 * `/kernel`.
 */
export function viewerApiPrefix(projectId: string): string {
  return `${REGISTRY_KERNELS_PATH}/${encodeURIComponent(projectId)}`;
}

export async function fetchRegistryProjects(signal?: AbortSignal): Promise<RegistryProject[]> {
  const body = await requestJson<RegistryProjectsResponse | RegistryProject[]>(
    REGISTRY_PROJECTS_PATH,
    signal,
    { offlineMessage: OBSERVATORY_API_OFFLINE_MESSAGE },
  );
  const projects = Array.isArray(body) ? body : body.projects;
  if (!Array.isArray(projects)) {
    throw new Error("Project registry returned an invalid project list.");
  }
  return projects.map(normalizeProject);
}

export async function launchRegistryProject(
  projectId: string,
  signal?: AbortSignal,
): Promise<ManagedProjectStatus> {
  const body = await requestJson<{ managed: ManagedProjectStatus }>(
    `${REGISTRY_PROJECTS_PATH}/${encodeURIComponent(projectId)}/launch`,
    signal,
    { method: "POST", offlineMessage: OBSERVATORY_API_OFFLINE_MESSAGE },
  );
  return normalizeManagedStatus(body.managed);
}

export async function stopRegistryProject(
  projectId: string,
  signal?: AbortSignal,
): Promise<ManagedProjectStatus> {
  const body = await requestJson<{ managed: ManagedProjectStatus }>(
    `${REGISTRY_PROJECTS_PATH}/${encodeURIComponent(projectId)}/stop`,
    signal,
    { method: "POST", offlineMessage: OBSERVATORY_API_OFFLINE_MESSAGE },
  );
  return normalizeManagedStatus(body.managed);
}

export async function fetchProjectLogs(
  projectId: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const body = await requestJson<{ lines?: unknown }>(
    `${REGISTRY_PROJECTS_PATH}/${encodeURIComponent(projectId)}/logs`,
    signal,
    { offlineMessage: OBSERVATORY_API_OFFLINE_MESSAGE },
  );
  if (!Array.isArray(body.lines) || !body.lines.every((line) => typeof line === "string")) {
    throw new Error("Project logs returned an invalid response.");
  }
  return body.lines;
}

export async function fetchTraceSessions(
  projectId: string,
  signal?: AbortSignal,
): Promise<KernelTraceSessionListResponse> {
  return requestJson<KernelTraceSessionListResponse>(
    `${viewerApiPrefix(projectId)}${KERNEL_TRACE_READ_PATHS.listTraceSessions}`,
    signal,
  );
}

export async function fetchTraceSessionDetail(
  projectId: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<KernelTraceSessionDetail> {
  return requestJson<KernelTraceSessionDetail>(
    `${viewerApiPrefix(projectId)}${KERNEL_TRACE_READ_PATHS.traceSessionDetail(sessionId)}`,
    signal,
  );
}

/**
 * The mode from GET /api/health. The UI reads the /api alias of /health,
 * because the services-01 proxy sends only /api/* and /registry/* to the API.
 * An answer with no known mode, such as an older API, counts as local.
 */
export async function fetchObservatoryMode(signal?: AbortSignal): Promise<ObservatoryMode> {
  const response = await fetch(OBSERVATORY_HEALTH_PATH, {
    headers: { accept: "application/json" },
    signal,
  });
  if (!response.ok) {
    // Startup only needs the status. Body cleanup must not delay its retry.
    void response.body?.cancel().catch(() => {});
    throw new Error(`Request failed (${response.status}).`);
  }
  const body: { mode?: unknown } = await response.json();
  return body.mode === OBSERVATORY_MODE.server ? OBSERVATORY_MODE.server : OBSERVATORY_MODE.local;
}

/** The prefix the viewer appends `/engine-runs/...` to (gateway call content). */
export const ENGINE_RUNS_API_PREFIX = "/api";

/** The prefix the viewer appends kernel paths to, for the kernel spans of an engine run. */
export const ARCHON_HOME_KERNEL_PREFIX = "/api/archon-home";

/** The engine runs of the Archon home, newest first. */
export async function fetchEngineRuns(signal?: AbortSignal): Promise<EngineRunListResponse> {
  return requestJson<EngineRunListResponse>(
    `${ENGINE_RUNS_API_PREFIX}/engine-runs`,
    signal,
    { offlineMessage: OBSERVATORY_API_OFFLINE_MESSAGE },
  );
}

/** One engine run as a span tree (wire form: times are ISO strings). */
export async function fetchEngineRun(
  engine: string,
  runId: string,
  signal?: AbortSignal,
): Promise<EngineRunResponse> {
  return requestJson<EngineRunResponse>(
    `${ENGINE_RUNS_API_PREFIX}/engine-runs/${encodeURIComponent(engine)}/${encodeURIComponent(runId)}`,
    signal,
    { offlineMessage: OBSERVATORY_API_OFFLINE_MESSAGE },
  );
}

export interface ActionFilter {
  thread?: string;
  target?: string;
}

/** Reads the machine's shared action log through GET /api/actions, oldest record first. */
export async function fetchActions(
  filter: ActionFilter,
  signal?: AbortSignal,
): Promise<{ path: string; records: ActionRecord[] }> {
  const params = new URLSearchParams();
  if (filter.thread) params.set("thread", filter.thread);
  if (filter.target) params.set("target", filter.target);
  const query = params.toString();
  return requestJson<{ path: string; records: ActionRecord[] }>(
    `/api/actions${query ? `?${query}` : ""}`,
    signal,
    { offlineMessage: OBSERVATORY_API_OFFLINE_MESSAGE },
  );
}

async function requestJson<T>(
  url: string,
  signal?: AbortSignal,
  { offlineMessage = "Harness not running.", ...init }: RequestInit & { offlineMessage?: string } = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("accept")) headers.set("accept", "application/json");
  const response = await fetch(url, {
    ...init,
    headers,
    signal,
  });
  if (!response.ok) {
    const message = await responseMessage(response, offlineMessage);
    throw new Error(message ?? `Request failed (${response.status}).`);
  }
  return (await response.json()) as T;
}

async function responseMessage(response: Response, offlineMessage: string): Promise<string | null> {
  try {
    const body = (await response.json()) as {
      error?: unknown;
      message?: unknown;
      live?: unknown;
    };
    if (typeof body.error === "string") return body.error;
    if (typeof body.message === "string") return body.message;
    if (body.live === false) return offlineMessage;
  } catch {
    // A status-only error is sufficient for non-JSON responses.
  }
  return null;
}

function normalizeProject(value: RegistryProject): RegistryProject {
  if (
    !value ||
    typeof value !== "object" ||
    typeof value.id !== "string" ||
    typeof value.name !== "string"
  ) {
    throw new Error("Project registry contains an invalid project.");
  }
  return {
    ...value,
    live: value.live === true,
    writable: value.writable === true,
    tracesAvailable: value.tracesAvailable !== false,
    launchable: value.launchable === true,
    managed: normalizeManagedStatus(value.managed),
    extensionPackage:
      typeof value.extensionPackage === "string" ? value.extensionPackage : null,
  };
}

const MANAGED_STATES = new Set<ManagedProjectState>([
  "idle",
  "starting",
  "running",
  "stopped",
  "exited",
  "failed",
]);

function normalizeManagedStatus(value: unknown): ManagedProjectStatus {
  if (!value || typeof value !== "object") return { state: "idle" };
  const candidate = value as Partial<ManagedProjectStatus>;
  const state =
    typeof candidate.state === "string"
    && MANAGED_STATES.has(candidate.state as ManagedProjectState)
      ? (candidate.state as ManagedProjectState)
      : "idle";
  return {
    state,
    ...(typeof candidate.pid === "number" ? { pid: candidate.pid } : {}),
    ...(typeof candidate.exitCode === "number"
      ? { exitCode: candidate.exitCode }
      : {}),
    ...(typeof candidate.startedAt === "string"
      ? { startedAt: candidate.startedAt }
      : {}),
  };
}
