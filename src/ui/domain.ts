/**
 * The Schemas of the data the components keep. API answers are plain JSON,
 * checked at the API boundary (api.ts) and kept by identity here: a guard
 * checks the shape a component relies on.
 */
import type { KernelTraceSessionDetail, KernelTraceSessionSummary } from "@codecaine-ai/agent-kernel-viewer-core";
import type { EngineRunListResponse, reviveEngineRun } from "@codecaine-ai/agent-kernel-viewer-read-service/wire";
import { Schema } from "effect";

import type { ActionRecord, ManagedProjectStatus, RegistryProject } from "./api";
import type { Route } from "./router";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A page of the app (router.ts), kept by identity. */
export const RouteValue = Schema.declare((value: unknown): value is Route => isRecord(value) && typeof value["page"] === "string", {
  identifier: "Route",
});

/** A page of local mode: the Action log, a project's Traces page or the Runs page. */
export const LocalRouteValue = Schema.declare(
  (value: unknown): value is Extract<Route, { page: "actions" | "traces" | "runs" }> =>
    isRecord(value) && (value["page"] === "actions" || value["page"] === "traces" || value["page"] === "runs"),
  { identifier: "LocalRoute" },
);

export const ModeValue = Schema.Literals(["server", "local"]);

export const RegistryProjectValue = Schema.declare(
  (value: unknown): value is RegistryProject => isRecord(value) && typeof value["id"] === "string" && typeof value["name"] === "string",
  { identifier: "RegistryProject" },
);

export const ManagedStatusValue = Schema.declare(
  (value: unknown): value is ManagedProjectStatus => isRecord(value) && typeof value["state"] === "string",
  { identifier: "ManagedProjectStatus" },
);

export type EngineRunSummary = EngineRunListResponse["engine_runs"][number];
export type TraceSpan = ReturnType<typeof reviveEngineRun>["spans"][number];

export const EngineRunSummaryValue = Schema.declare(
  (value: unknown): value is EngineRunSummary => isRecord(value) && typeof value["engine"] === "string" && typeof value["runId"] === "string",
  { identifier: "EngineRunSummary" },
);

export const TraceSpansValue = Schema.declare((value: unknown): value is ReadonlyArray<TraceSpan> => Array.isArray(value), {
  identifier: "TraceSpans",
});

export const TraceSessionSummaryValue = Schema.declare(
  (value: unknown): value is KernelTraceSessionSummary => isRecord(value) && typeof value["id"] === "string",
  { identifier: "KernelTraceSessionSummary" },
);

export const TraceSessionDetailValue = Schema.declare(
  (value: unknown): value is KernelTraceSessionDetail => isRecord(value) && isRecord(value["session"]) && Array.isArray(value["events"]),
  { identifier: "KernelTraceSessionDetail" },
);

export const ActionRecordValue = Schema.declare(
  (value: unknown): value is ActionRecord => isRecord(value) && typeof value["id"] === "number" && typeof value["target"] === "string",
  { identifier: "ActionRecord" },
);

/** The key of a run (`engine/runId`): the Runs page names its run by it, and each shell matches the name to its route. */
export const runKeyOf = (run: { readonly engine: string; readonly runId: string }): string => `${run.engine}/${run.runId}`;

/** The text of a failure, else the fallback. */
export const errorMessage = (cause: unknown, fallback: string): string =>
  isRecord(cause) && typeof cause["message"] === "string" && cause["message"] !== "" ? cause["message"] : fallback;
