import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { Elysia } from "elysia";
import { openActionLog } from "@codecaine-ai/action-log";
import {
  containers, ensureKernelObservabilitySchema, openKernelDatabase, traceBlobs, traceEvents,
} from "@codecaine-ai/agent-kernel-db";

import { createObservatoryApp } from "../../src/server/app";
import { engineRunSettingsFromEnv, type ObservatoryMode } from "../../src/server/engine-runs";
import { loadRegistry } from "../../src/server/registry";

const timestamp = "2026-07-30T12:00:00.000Z";
const blobHash = `b1-${"a".repeat(64)}`;
const ids: Record<string, string> = {
  id: "fixture", containerId: "fixture", runId: "run-1", turnNumber: "1",
  hash: blobHash, engine: "archon", name: "review",
  sessionId: "ses_01JZ8Q4V6X2M9R3T5W7Y1A3C5E", callId: "00000000-0000-4000-8000-000000000000",
};
const queries: Record<string, string> = {
  "/api/node-calls": "?kind=thread&id=fixture",
  "/api/calls/:callId/messages": "?from=0&to=1",
  "/api/tokens": "?range=all",
};

async function seedKernel(directory: string, label: string) {
  mkdirSync(directory, { recursive: true });
  const writer = openKernelDatabase({ path: join(directory, "trace.db") });
  try {
    await ensureKernelObservabilitySchema(writer.db);
    await writer.db.insert(containers).values({
      id: "fixture", kernelId: label, kind: label === "archon" ? "session" : "layout-session", label, appKey: ["fixture"],
      status: "done", createdAt: timestamp, startedAt: timestamp, endedAt: timestamp,
    });
    await writer.db.insert(traceEvents).values({
      eventId: "event-1", containerId: "fixture", runId: "run-1", type: "pi_request_snapshot",
      source: "fixture", traceLevel: 0, timestamp,
      eventData: { turn_number: 1, message_refs: [], system_prompt_blob_hash: blobHash },
    });
    await writer.db.insert(traceBlobs).values({
      hash: blobHash, kind: "text", mimeType: "text/plain", byteLength: Buffer.byteLength(label),
      data: Buffer.from(label), createdAt: timestamp,
    });
  } finally {
    writer.close();
  }
}

// Called only by the preflight, in its private working directory.
export async function capture() {
  const registry = await loadRegistry(process.env.OBSERVATORY_REGISTRY_PATH);
  const settings = engineRunSettingsFromEnv();
  const actions = openActionLog({ path: process.env.CODECAINE_ACTION_LOG });
  actions.record({ at: timestamp, agent: "fixture", runId: "run-1", threadId: "thread-1",
    tool: "read", target: "fixture", result: "ok" });
  actions.close();

  function createApp(mode: ObservatoryMode) {
    return createObservatoryApp(registry, {
      mode, autoLaunch: false, startLiveness: false,
      fetch: async () => new Response(null, { status: 503 }),
      engineRuns: { ...settings, gateway: mode === "local" ? null : {
        url: process.env.TRACES_SQL_URL!, user: "fixture", password: "fixture",
        fetch: async () => new Response(""),
      } },
    });
  }

  async function collect(mode: ObservatoryMode, observatory: ReturnType<typeof createApp>, database: string) {
    if (!(observatory.app instanceof Elysia)) throw new Error("Cannot enumerate registered routes");
    for (const { method, path } of observatory.app.routes) {
      if (database === "invalid" && (!path.includes("/kernel/") || method !== "GET")) continue;
      if (method !== "GET" && method !== "ALL") continue;
      const url = path.replace(/:(\w+)/g, (_, key: string) => {
        if (!Object.hasOwn(ids, key)) throw new Error(`Missing capture ID for ${path}`);
        return ids[key]!;
      }).replace("*", "catalog/agents") + (queries[path] ?? "");
      const response = await observatory.app.handle(new Request(`http://observatory${url}`));
      const type = response.headers.get("content-type");
      const body: unknown = type?.includes("json") ? await response.json() : await response.text();
      const line = { database, mode, path, url, status: response.status, type, body };
      console.log(JSON.stringify(line, (key, value: unknown) => {
        if (path === "/api/actions" && key === "path" && value === process.env.CODECAINE_ACTION_LOG) {
          return "<fixture>/actions.sqlite";
        }
        const wallClock = (path === "/registry/projects" && key === "checkedAt")
          || (["/api/status", "/api/unlinked-calls"].includes(path) && key === "queriedAt")
          || (path === "/api/tokens" && key === "to");
        return wallClock && typeof value === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(value)
          ? "<clock>" : value;
      }));
    }
  }

  const local = createApp("local");
  const server = createApp("server");
  try {
    await collect("local", local, "absent");
    await collect("server", server, "absent");
    await seedKernel(registry.projects[0]!.kernelRoot, "project");
    await seedKernel(join(settings.archonHome, ".agent-kernel"), "archon");
    await collect("local", local, "seeded");
    await collect("server", server, "seeded");
  } finally {
    await Promise.all([local.close(), server.close()]);
  }

  // Opening a broken database must preserve the read error through both adapters.
  for (const directory of [registry.projects[0]!.kernelRoot, join(settings.archonHome, ".agent-kernel")]) {
    renameSync(directory, directory + "-seeded");
    mkdirSync(directory);
    await Bun.write(join(directory, "trace.db"), "invalid sqlite fixture");
  }
  const broken = createApp("local");
  try {
    await collect("local", broken, "invalid");
  } finally {
    await broken.close();
  }
}
