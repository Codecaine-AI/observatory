export const OBSERVATORY_HEALTH_PATH = "/api/health";
export const REGISTRY_PROJECTS_PATH = "/registry/projects";
export const REGISTRY_KERNELS_PATH = "/registry/kernels";

/** Local mode serves one machine. Server mode serves a shared read-only host. */
export const OBSERVATORY_MODE = {
  local: "local",
  server: "server",
} as const;

export type ObservatoryMode = (typeof OBSERVATORY_MODE)[keyof typeof OBSERVATORY_MODE];
