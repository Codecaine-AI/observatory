export const OBSERVATORY_HEALTH_PATH = "/api/health";
export const REGISTRY_PROJECTS_PATH = "/registry/projects";
export const REGISTRY_KERNELS_PATH = "/registry/kernels";

/** The prefix for engine-run and Session routes. */
export const ENGINE_RUNS_API_PREFIX = "/api";
/** The prefix for kernel paths such as `/kernel/blobs/:hash` in the Archon home. */
export const ARCHON_HOME_KERNEL_PREFIX = "/api/archon-home";

/** Local mode serves one machine. Server mode serves a shared read-only host. */
export const OBSERVATORY_MODE = {
  local: "local",
  server: "server",
} as const;

export type ObservatoryMode = (typeof OBSERVATORY_MODE)[keyof typeof OBSERVATORY_MODE];

export const MANAGED_PROJECT_STATES = [
  "idle",
  "starting",
  "running",
  "stopped",
  "exited",
  "failed",
] as const;

export type ManagedProjectState = (typeof MANAGED_PROJECT_STATES)[number];

// ManagedProjectStatus stays a TypeScript type: the UI shares it, and MANAGED_PROJECT_STATES lists its states.
export interface ManagedProjectStatus {
  state: ManagedProjectState;
  pid?: number;
  /** Set only while `pid` leads the process group of the run, so `kill -9 -- -<pid>` reaches this run and nothing else. */
  leadsGroup?: true;
  exitCode?: number;
  startedAt?: string;
}
