import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { openActionLog } from "@codecaine-ai/action-log";
import { ConfigProvider } from "effect";
import {
  containers,
  ensureKernelObservabilitySchema,
  openKernelDatabase,
  piAgentSessions,
  traceBlobs,
  traceEvents,
} from "@codecaine-ai/agent-kernel-db";

import { createObservatoryApp, type ObservatoryApp } from "../src/server/app";
import type { FetchLike } from "../src/server/liveness";
import type {
  LoadedRegistry,
  ResolvedRegistryProject,
} from "../src/server/registry";

const temporaryDirectories: string[] = [];
const openApps: ObservatoryApp[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "observatory-server-"));
  temporaryDirectories.push(directory);
  return directory;
}

function project(
  overrides: Partial<ResolvedRegistryProject> = {},
): ResolvedRegistryProject {
  const directory = overrides.kernelRoot ?? makeTemporaryDirectory();
  return {
    id: "fixture",
    name: "Fixture",
    kernelId: "fixture-kernel",
    kernelRoot: directory,
    dbPath: join(directory, "trace.db"),
    catalogRoots: [],
    readApiBaseUrl: "http://127.0.0.1:9876",
    viewerBaseUrl: null,
    extensionPackage: null,
    launchCommand: null,
    autoLaunch: false,
    writable: true,
    manifest: null,
    ...overrides,
  };
}

function registry(entry: ResolvedRegistryProject): LoadedRegistry {
  return {
    path: join(entry.kernelRoot, "registry.json"),
    directory: entry.kernelRoot,
    registryVersion: 1,
    projects: [entry],
  };
}

function buildApp(
  entry: ResolvedRegistryProject,
  fetchImpl: FetchLike,
  configProvider?: ConfigProvider.ConfigProvider,
): ObservatoryApp {
  const observatory = createObservatoryApp(registry(entry), {
    fetch: fetchImpl,
    startLiveness: false,
    liveness: { timeoutMs: 100 },
    ...(configProvider ? { configProvider } : {}),
  });
  openApps.push(observatory);
  return observatory;
}

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("liveness and kernel passthrough", () => {
  test("reports live projects after an on-demand health probe", async () => {
    const calls: string[] = [];
    const fetchMock = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return Response.json({ status: "ok" });
    });
    const entry = project();
    const { app } = buildApp(entry, fetchMock);

    const response = await app.handle(
      new Request("http://observatory/registry/projects"),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      projects: [{ id: "fixture", live: true, writable: true }],
    });
    expect(calls).toEqual(["http://127.0.0.1:9876/health"]);
  });

  test("returns exact offline response without attempting a kernel request", async () => {
    const calls: string[] = [];
    const fetchMock = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      throw new Error("connection refused");
    });
    const { app } = buildApp(project(), fetchMock);

    const response = await app.handle(
      new Request(
        "http://observatory/registry/kernels/fixture/kernel/sessions/session-1/transcript",
      ),
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ live: false });
    expect(calls).toEqual(["http://127.0.0.1:9876/health"]);
  });

  test("proxies catalog method, query, body, status, and response headers", async () => {
    const requests: Array<{ url: string; method: string; body: string }> = [];
    const fetchMock = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/health")) return Response.json({ status: "ok" });
      requests.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? await new Response(init.body).text() : "",
      });
      return Response.json(
        { hash: "pk1-new" },
        { status: 202, headers: { "x-harness": "fixture" } },
      );
    });
    const { app } = buildApp(project(), fetchMock);

    const response = await app.handle(
      new Request(
        "http://observatory/registry/kernels/fixture/kernel/catalog/agents/writer/prompt?mode=save",
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ version: 1 }),
        },
      ),
    );

    expect(response.status).toBe(202);
    expect(response.headers.get("x-harness")).toBe("fixture");
    expect(await response.json()).toEqual({ hash: "pk1-new" });
    expect(requests).toEqual([
      {
        url: "http://127.0.0.1:9876/kernel/catalog/agents/writer/prompt?mode=save",
        method: "PUT",
        body: '{"version":1}',
      },
    ]);
  });

  test("proxies app-specific kernel routes through the standard upstream prefix", async () => {
    const calls: string[] = [];
    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/health")) return Response.json({ status: "ok" });
      return Response.json({
        sessions: [{ id: "pi-session-1", messages: [] }],
      });
    };
    const { app } = buildApp(project(), fetchMock);

    const response = await app.handle(
      new Request(
        "http://observatory/registry/kernels/fixture/kernel/sessions/session-1/transcript?images=metadata",
      ),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      sessions: [{ id: "pi-session-1", messages: [] }],
    });
    expect(calls).toEqual([
      "http://127.0.0.1:9876/health",
      "http://127.0.0.1:9876/kernel/sessions/session-1/transcript?images=metadata",
    ]);
  });

  test("keeps every cookie that a harness answer sets", async () => {
    const fetchMock: FetchLike = async (input) => {
      if (String(input).endsWith("/health")) return Response.json({ status: "ok" });
      const headers = new Headers();
      headers.append("set-cookie", "a=1");
      headers.append("set-cookie", "b=2");
      return new Response("{}", { headers });
    };
    const { app } = buildApp(project(), fetchMock);

    const response = await app.handle(
      new Request("http://observatory/registry/kernels/fixture/kernel/sessions/session-1/transcript"),
    );

    expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
  });

  test("returns a compressed harness answer that a client can read", async () => {
    const harness = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname === "/health"
          ? Response.json({ status: "ok" })
          : new Response(Bun.gzipSync('{"sessions":[]}'), {
              headers: { "content-type": "application/json", "content-encoding": "gzip" },
            }),
    });
    try {
      const { app } = buildApp(project({ readApiBaseUrl: `http://127.0.0.1:${harness.port}` }), fetch);

      const response = await app.handle(
        new Request("http://observatory/registry/kernels/fixture/kernel/sessions/session-1/transcript"),
      );

      // The body is plain JSON here, so an encoding header would make the browser refuse it.
      expect(await response.text()).toBe('{"sessions":[]}');
      expect(response.headers.get("content-encoding")).toBeNull();
      expect(response.headers.get("content-type")).toBe("application/json");
    } finally {
      await harness.stop(true);
    }
  });

  test("blocks catalog mutations before probing when the registry marks a project read-only", async () => {
    let calls = 0;
    const fetchMock = (async () => {
      calls += 1;
      return Response.json({});
    });
    const { app } = buildApp(project({ writable: false }), fetchMock);

    const response = await app.handle(
      new Request(
        "http://observatory/registry/kernels/fixture/kernel/catalog/agents/a/prompt",
        { method: "PUT", body: "{}" },
      ),
    );

    expect(response.status).toBe(403);
    expect(calls).toBe(0);
  });

  test("falls back to Canvas's legacy API prefix for app-specific routes", async () => {
    const calls: string[] = [];
    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/health")) return Response.json({ status: "ok" });
      if (url.includes("/api/agent/kernel/")) {
        return Response.json({
          sessions: [{ id: "pi-session-1", messages: [] }],
        });
      }
      return new Response("NOT_FOUND", { status: 404 });
    };
    const { app } = buildApp(project(), fetchMock);

    const response = await app.handle(
      new Request(
        "http://observatory/registry/kernels/fixture/kernel/sessions/session-1/transcript",
      ),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      sessions: [{ id: "pi-session-1", messages: [] }],
    });
    expect(calls).toEqual([
      "http://127.0.0.1:9876/health",
      "http://127.0.0.1:9876/kernel/sessions/session-1/transcript",
      "http://127.0.0.1:9876/api/agent/kernel/sessions/session-1/transcript",
    ]);
  });
});

describe("prompt-edit session passthrough", () => {
  test("proxies session creation and driving routes for a writable project", async () => {
    const requests: Array<{ url: string; method: string; body: string }> = [];
    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/health")) return Response.json({ status: "ok" });
      requests.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? await new Response(init.body as BodyInit).text() : "",
      });
      return Response.json({ ok: true });
    };
    const { app } = buildApp(project(), fetchMock);
    const base = "http://observatory/registry/kernels/fixture/kernel";

    for (const [path, body] of [
      ["/catalog/agents/prompt-editor/edit-sessions", '{"requests":[]}'],
      ["/prompt-edit-sessions/session-1/requests", '{"text":"tighten it"}'],
      ["/prompt-edit-sessions/session-1/requests/R1/accept", "{}"],
    ] as const) {
      const response = await app.handle(
        new Request(`${base}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      );
      expect(response.status).toBe(200);
    }

    expect(requests).toEqual([
      {
        url: "http://127.0.0.1:9876/kernel/catalog/agents/prompt-editor/edit-sessions",
        method: "POST",
        body: '{"requests":[]}',
      },
      {
        url: "http://127.0.0.1:9876/kernel/prompt-edit-sessions/session-1/requests",
        method: "POST",
        body: '{"text":"tighten it"}',
      },
      {
        url: "http://127.0.0.1:9876/kernel/prompt-edit-sessions/session-1/requests/R1/accept",
        method: "POST",
        body: "{}",
      },
    ]);
  });

  test("streams session SSE events through the proxy", async () => {
    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/health")) return Response.json({ status: "ok" });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('event: status\ndata: {"state":"running"}\n\n'),
          );
          controller.close();
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      });
    };
    const { app } = buildApp(project(), fetchMock);

    const response = await app.handle(
      new Request(
        "http://observatory/registry/kernels/fixture/kernel/prompt-edit-sessions/session-1/events",
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(await response.text()).toBe(
      'event: status\ndata: {"state":"running"}\n\n',
    );
  });

  test("blocks session mutations for read-only projects without probing", async () => {
    let calls = 0;
    const fetchMock: FetchLike = async () => {
      calls += 1;
      return Response.json({});
    };
    const { app } = buildApp(project({ writable: false }), fetchMock);
    const base = "http://observatory/registry/kernels/fixture/kernel";

    for (const path of [
      "/catalog/agents/prompt-editor/edit-sessions",
      "/prompt-edit-sessions/session-1/requests",
      "/prompt-edit-sessions/session-1/requests/R1/accept",
      "/prompt-edit-sessions/session-1/requests/R1/undo",
    ]) {
      const response = await app.handle(
        new Request(`${base}${path}`, { method: "POST", body: "{}" }),
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: "Project catalog is read-only",
      });
    }
    expect(calls).toBe(0);
  });

  test("keeps session reads available for read-only projects", async () => {
    const calls: string[] = [];
    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/health")) return Response.json({ status: "ok" });
      return Response.json({ session: { id: "session-1" } });
    };
    const { app } = buildApp(project({ writable: false }), fetchMock);

    const response = await app.handle(
      new Request(
        "http://observatory/registry/kernels/fixture/kernel/prompt-edit-sessions/session-1",
      ),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ session: { id: "session-1" } });
    expect(calls).toEqual([
      "http://127.0.0.1:9876/health",
      "http://127.0.0.1:9876/kernel/prompt-edit-sessions/session-1",
    ]);
  });
});

describe("action log ingest", () => {
  test("returns the records of one thread from the shared action log", async () => {
    const logPath = join(makeTemporaryDirectory(), "action-log.sqlite");
    const writer = openActionLog({ path: logPath });
    for (const threadId of ["thread-a", "thread-b"]) {
      writer.record({
        runId: `run-${threadId}`,
        threadId,
        agent: "claude-code",
        tool: "place_shape",
        target: "canvases/payments-flow",
        result: `ok for ${threadId}`,
        at: "2026-11-01T12:00:00.000Z",
      });
    }
    writer.close();

    const fixture = new Database(logPath);
    try {
      expect(fixture.query("PRAGMA journal_mode = DELETE").get()).toEqual({
        journal_mode: "delete",
      });
    } finally {
      fixture.close();
    }
    const before = readFileSync(logPath);
    const { app } = buildApp(
      project(),
      async () => Response.json({ status: "ok" }),
      ConfigProvider.fromUnknown({ CODECAINE_ACTION_LOG: logPath }),
    );

    const response = await app.handle(
      new Request("http://observatory/api/actions?thread=thread-b"),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      path: logPath,
      records: [
        {
          id: 2,
          runId: "run-thread-b",
          threadId: "thread-b",
          agent: "claude-code",
          tool: "place_shape",
          target: "canvases/payments-flow",
          result: "ok for thread-b",
          snapshotId: null,
          at: "2026-11-01T12:00:00.000Z",
        },
      ],
    });

    const after = readFileSync(logPath);
    const reader = new Database(logPath, { readonly: true });
    try {
      expect({
        journalMode: reader.query("PRAGMA journal_mode").get(),
        sameBytes: after.equals(before),
      }).toEqual({
        journalMode: { journal_mode: "delete" },
        sameBytes: true,
      });
    } finally {
      reader.close();
    }
  });
});

describe("local read-only trace routes", () => {
  test("serves session list, detail, container trace, and blobs from SQLite", async () => {
    const directory = makeTemporaryDirectory();
    const dbPath = join(directory, "trace.db");
    const writer = openKernelDatabase({ path: dbPath });
    await ensureKernelObservabilitySchema(writer.db);
    const timestamp = "2026-07-30T12:00:00.000Z";
    const hash = `b1-${"a".repeat(64)}`;

    await writer.db.insert(containers).values({
      id: "session-1",
      kernelId: "fixture-kernel",
      kind: "layout-session",
      appKey: ["session-1"],
      label: "Fixture trace",
      status: "done",
      metadata: { instruction: "Testing Observatory" },
      createdAt: timestamp,
      startedAt: timestamp,
      endedAt: timestamp,
    });
    await writer.db.insert(piAgentSessions).values({
      id: "pi-1",
      containerId: "session-1",
      agentName: "writer",
      status: "ended",
      createdAt: timestamp,
      endedAt: timestamp,
    });
    await writer.db.insert(traceEvents).values({
      eventId: "event-1",
      containerId: "session-1",
      piSessionId: "pi-1",
      type: "app:test",
      source: "fixture",
      traceLevel: 0,
      eventData: { message: "visible" },
      timestamp,
    });
    await writer.db.insert(traceBlobs).values({
      hash,
      kind: "text",
      mimeType: "text/plain",
      byteLength: 7,
      data: Buffer.from("fixture"),
      createdAt: timestamp,
    });
    writer.close();

    const entry = project({ kernelRoot: directory, dbPath });
    const { app } = buildApp(
      entry,
      async () => Response.json({ status: "ok" }),
    );
    const base =
      "http://observatory/registry/kernels/fixture/kernel";

    const listResponse = await app.handle(
      new Request(`${base}/trace-sessions`),
    );
    expect(listResponse.status).toBe(200);
    expect(await listResponse.json()).toMatchObject({
      trace_sessions: [
        {
          id: "session-1",
          topic: "Testing Observatory",
          piSessionCount: 1,
          eventCount: 1,
          engine: null,
          runId: null,
          nodePath: null,
          invocationId: null,
          attemptId: null,
          loopPath: null,
        },
      ],
    });

    for (const path of [
      "/trace-sessions/session-1",
      "/containers/session-1/trace",
    ]) {
      const detailResponse = await app.handle(new Request(`${base}${path}`));
      expect(detailResponse.status).toBe(200);
      expect(await detailResponse.json()).toMatchObject({
        session: { id: "session-1" },
        events: [{ eventId: "event-1", eventData: { message: "visible" } }],
      });
    }

    const blobResponse = await app.handle(
      new Request(`${base}/blobs/${hash}`),
    );
    expect(blobResponse.status).toBe(200);
    expect(blobResponse.headers.get("content-type")).toBe("text/plain");
    expect(await blobResponse.text()).toBe("fixture");
  });

  test("treats a missing database as no traces yet", async () => {
    const entry = project();
    const calls: string[] = [];
    const { app } = buildApp(
      entry,
      async (input) => {
        calls.push(String(input));
        return Response.json({ status: "ok" });
      },
    );

    const response = await app.handle(
      new Request(
        "http://observatory/registry/kernels/fixture/kernel/trace-sessions",
      ),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ trace_sessions: [] });

    const base = "http://observatory/registry/kernels/fixture/kernel";
    for (const path of [
      "/trace-sessions/session-1",
      "/containers/session-1/trace",
      `/blobs/b1-${"a".repeat(64)}`,
      "/runs/run-1/turns/1/context",
    ]) {
      const missing = await app.handle(new Request(`${base}${path}`));
      expect(missing.status).toBe(404);
    }
    expect(calls).toEqual([]);
  });
});

describe("local mode", () => {
  test.each([["/health"], ["/api/health"]])("reports its mode and project count on %s", async (path) => {
    const { app } = buildApp(project(), async () => Response.json({ status: "ok" }));

    const response = await app.handle(new Request(`http://observatory${path}`));

    expect(await response.json()).toEqual({ status: "ok", mode: "local", projects: 1 });
  });

  test("mounts no Session route, though a gateway is set", async () => {
    const clickHouseRequests: string[] = [];
    const entry = project();
    const observatory = createObservatoryApp(registry(entry), {
      fetch: async () => Response.json({ status: "ok" }),
      startLiveness: false,
      autoLaunch: false,
      engineRuns: {
        archonHome: entry.kernelRoot,
        gateway: {
          url: "https://clickhouse.test/",
          user: "reader",
          password: "test-only",
          fetch: async (input) => {
            clickHouseRequests.push(String(input));
            return new Response("");
          },
        },
      },
    });
    openApps.push(observatory);

    for (const path of ["/api/sessions", "/api/sessions/ses_01JZ8Q4V6X2M9R3T5W7Y1A3C5E/work", "/api/orphans", "/api/unlinked-calls", "/api/engine-runs/archon/run-1/session", "/api/status", "/api/workflows"]) {
      expect((await observatory.app.handle(new Request(`http://observatory${path}`))).status).toBe(404);
    }
    expect(clickHouseRequests).toEqual([]);
  });
});
