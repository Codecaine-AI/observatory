import { existsSync, statSync } from "node:fs";

import {
  openKernelDatabaseReadOnly,
  type KernelDatabaseHandle,
} from "@codecaine-ai/agent-kernel-db";
import {
  createContainerReadService,
  type KernelReadApiService,
} from "@codecaine-ai/agent-kernel";
import type { KernelTraceReadQuery } from "@codecaine-ai/agent-kernel/read-api";

import type { ResolvedRegistryProject } from "./registry";

export class ProjectDatabaseManager {
  readonly #databases = new Map<string, {
    device: number;
    inode: number;
    handle: KernelDatabaseHandle;
    service: KernelReadApiService;
  }>();

  getService(project: ResolvedRegistryProject): KernelReadApiService | null {
    const file = statSync(project.dbPath, { throwIfNoEntry: false });
    const cached = this.#databases.get(project.id);
    if (cached) {
      if (file && cached.device === file.dev && cached.inode === file.ino) {
        return cached.service;
      }
      cached.handle.close();
      this.#databases.delete(project.id);
    }
    if (!file) return null;

    const handle = openKernelDatabaseReadOnly(project.dbPath);
    const standard = createContainerReadService({ db: handle.db });
    const service: KernelReadApiService = {
      ...standard,
      async listSessionContainers(query: KernelTraceReadQuery = {}) {
        // The kernel defaults to ordinary sessions. Observatory also lists layouts.
        const queries = query.kind || query.engine || query.runId
          ? [query]
          : [query, { ...query, kind: "layout-session" }];
        const lists = await Promise.all(queries.map(q => standard.listSessionContainers(q)));
        const sessions = lists.flatMap(list => list.trace_sessions).map(session => {
          if (session.kind !== "layout-session") return session;
          const topic = metadataString(session.metadata, "topic")
            ?? metadataString(session.metadata, "instruction")
            ?? session.topic;
          return { ...session, topic };
        });
        sessions.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
        const limit = Math.max(1, Math.min(query.limit ?? 100, 500));
        return { trace_sessions: sessions.slice(0, limit) };
      },
    };
    this.#databases.set(project.id, { handle, service, device: file.dev, inode: file.ino });
    return service;
  }

  hasDatabase(project: ResolvedRegistryProject): boolean {
    return existsSync(project.dbPath);
  }

  close(): void {
    for (const { handle } of this.#databases.values()) {
      handle.close();
    }
    this.#databases.clear();
  }
}

function metadataString(
  metadata: Record<string, unknown>,
  key: string,
): string | null {
  const value = metadata[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}
