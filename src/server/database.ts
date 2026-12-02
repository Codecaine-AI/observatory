import { existsSync } from "node:fs";

import { Effect } from "effect";

import {
  listSessionContainersWithStats,
  openKernelDatabaseReadOnly,
  type KernelDatabaseHandle,
} from "@codecaine-ai/agent-kernel-db";
import {
  createContainerReadService,
  type KernelReadApiService,
  type KernelSessionContainerSummary,
} from "@codecaine-ai/agent-kernel";
import type { KernelTraceReadQuery } from "@codecaine-ai/agent-kernel/read-api";

import type { ResolvedRegistryProject } from "./registry";
import { foreign, runPromise, runSync } from "./run";

export class ProjectDatabaseManager {
  readonly #handles = new Map<string, KernelDatabaseHandle>();
  readonly #services = new Map<string, KernelReadApiService>();

  getService(project: ResolvedRegistryProject): KernelReadApiService | null {
    const cached = this.#services.get(project.id);
    if (cached) return cached;

    let handle = this.#handles.get(project.id);
    if (!handle) {
      if (!existsSync(project.dbPath)) return null;
      const dbPath = project.dbPath;
      handle = runSync(Effect.try({ try: () => openKernelDatabaseReadOnly(dbPath), catch: foreign("open trace.db") }));
      this.#handles.set(project.id, handle);
    }
    const standard = createContainerReadService({ db: handle.db });
    const db = handle.db;
    // The kernel read API takes a Promise service: this method runs its Effect through the runner.
    const service: KernelReadApiService = {
      ...standard,
      listSessionContainers: (query: KernelTraceReadQuery = {}) =>
        runPromise(listSessionsAndLayouts(standard, db, query)),
    };
    this.#services.set(project.id, service);
    return service;
  }

  hasDatabase(project: ResolvedRegistryProject): boolean {
    return existsSync(project.dbPath);
  }

  close(): void {
    for (const handle of this.#handles.values()) {
      handle.close();
    }
    this.#handles.clear();
    this.#services.clear();
  }
}

/**
 * The standard session list, merged with the layout-session containers and
 * their stats, newest first, at most `query.limit` (100 by default, 500 at most).
 */
const listSessionsAndLayouts = Effect.fn("listSessionsAndLayouts")(function* (
  standard: KernelReadApiService,
  db: KernelDatabaseHandle["db"],
  query: KernelTraceReadQuery,
) {
  const [sessionList, layoutRows] = yield* Effect.all(
    [
      Effect.tryPromise({ try: () => standard.listSessionContainers(query), catch: foreign("kernel session list") }),
      Effect.tryPromise({
        try: () => listSessionContainersWithStats(db, { kind: "layout-session", limit: query.limit ?? 100 }),
        catch: foreign("kernel layout sessions"),
      }),
    ],
    { concurrency: 2 },
  );
  const layoutSessions = layoutRows.map(
    ({
      container,
      piSessionCount,
      eventCount,
      latestEventAt,
    }): KernelSessionContainerSummary => {
      const metadata =
        (container.metadata as Record<string, unknown> | null) ?? {};
      const topic =
        metadataString(metadata, "topic")
        ?? metadataString(metadata, "instruction")
        ?? container.label
        ?? null;
      return {
        id: container.id,
        containerId: container.id,
        kind: container.kind,
        label: container.label ?? container.id,
        topic,
        status: container.status,
        phase: container.phase ?? null,
        createdAt: container.createdAt,
        updatedAt:
          latestEventAt
          ?? container.endedAt
          ?? container.startedAt
          ?? container.createdAt,
        piSessionCount,
        eventCount,
        latestEventAt,
        metadata,
        engine: container.engine ?? null,
        runId: container.run_id ?? null,
        nodePath: container.node_path ?? null,
        invocationId: container.invocation_id ?? null,
        attemptId: container.attempt_id ?? null,
        loopPath: container.loop_path ?? null,
      };
    },
  );
  const limit = Math.max(1, Math.min(query.limit ?? 100, 500));
  return {
    trace_sessions: [
      ...sessionList.trace_sessions,
      ...layoutSessions,
    ]
      .sort((a, b) =>
        (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
      )
      .slice(0, limit),
  };
});

function metadataString(
  metadata: Record<string, unknown>,
  key: string,
): string | null {
  const value = metadata[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}
