import { existsSync, statSync } from "node:fs";

import {
  openKernelDatabaseReadOnly,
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
    retire: () => void;
    service: KernelReadApiService;
  }>();

  getService(project: ResolvedRegistryProject): KernelReadApiService | null {
    const file = statSync(project.dbPath, { throwIfNoEntry: false });
    const cached = this.#databases.get(project.id);
    if (cached) {
      if (file && cached.device === file.dev && cached.inode === file.ino) {
        return cached.service;
      }
      cached.retire();
      this.#databases.delete(project.id);
    }
    if (!file) return null;

    const handle = openKernelDatabaseReadOnly(project.dbPath);
    const standard = createContainerReadService({ db: handle.db });
    const reads: KernelReadApiService = {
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
    let activeReads = 0;
    let retired = false;
    function track<Args extends unknown[], Result>(operation: (...args: Args) => Promise<Result>) {
      return async (...args: Args): Promise<Result> => {
        activeReads++;
        try {
          return await operation.apply(reads, args);
        } finally {
          activeReads--;
          if (retired && activeReads === 0) handle.close();
        }
      };
    }
    const service: KernelReadApiService = {
      getContainerTrace: track(reads.getContainerTrace),
      listSessionContainers: track(reads.listSessionContainers),
      getBlob: track(reads.getBlob),
      getRunTurnContext: track(reads.getRunTurnContext),
    };
    this.#databases.set(project.id, {
      device: file.dev,
      inode: file.ino,
      service,
      retire() {
        retired = true;
        if (activeReads === 0) handle.close();
      },
    });
    return service;
  }

  hasDatabase(project: ResolvedRegistryProject): boolean {
    return existsSync(project.dbPath);
  }

  close(): void {
    for (const { retire } of this.#databases.values()) {
      retire();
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
