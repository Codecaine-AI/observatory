import { expect, jest, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";

import { createObservatoryApp } from "../src/server/app";
import { loadRegistry } from "../src/server/registry";

async function withPendingReadiness(run) {
  const directory = mkdtempSync(join(tmpdir(), "observatory-stop-"));
  const registryPath = join(directory, "registry.json");
  const offline = () => new Response(null, { status: 503 });
  const readinessStarted = Promise.withResolvers();
  const readinessResponse = Promise.withResolvers();
  const stopSignal = Promise.withResolvers();
  const exited = Promise.withResolvers();
  const closedStream = () => new ReadableStream({
    start(controller) { controller.close(); },
  });
  const child = {
    pid: 12345,
    // The launcher asks for each signal through stdin.
    stdin: { write: () => { stopSignal.resolve(); }, flush: () => {}, end: () => {} },
    exitCode: null,
    exited: exited.promise,
    stdout: closedStream(),
    stderr: closedStream(),
    kill: () => { stopSignal.resolve(); },
  };
  const exitChild = (code) => {
    child.exitCode = code;
    exited.resolve(code);
  };

  let observatory;
  let healthRequests = 0;
  const spawn = spyOn(Bun, "spawn").mockReturnValue(child);
  const kill = spyOn(process, "kill").mockImplementation((_pid, signal) => {
    // Signal 0 asks if the group exists. The fake child is its only process.
    if (signal === 0 && child.exitCode !== null) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    stopSignal.resolve();
    return true;
  });
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    await Bun.write(registryPath, JSON.stringify({
      registryVersion: 1,
      projects: [{
        id: "managed",
        name: "Managed",
        kernelRoot: ".agent-kernel",
        readApiBaseUrl: "http://managed.test",
        launchCommand: "exit 1",
      }],
    }));
    observatory = createObservatoryApp(await loadRegistry(registryPath), {
      startLiveness: false,
      autoLaunch: false,
      fetch: async () => {
        healthRequests += 1;
        if (healthRequests !== 2) return offline();
        readinessStarted.resolve();
        return readinessResponse.promise;
      },
      launcher: {
        initialPollDelayMs: 10,
        startTimeoutMs: 100,
        stopGraceMs: 1_000,
      },
    });
    const request = (path, method = "GET") =>
      observatory.app.handle(new Request(`http://observatory${path}`, { method }));
    const stop = () => request("/registry/projects/managed/stop", "POST");
    const managedStatus = async () => {
      const response = await request("/registry/projects");
      const { projects: [project] } = await response.json();
      return project.managed;
    };
    const logs = async () => {
      const response = await request("/registry/projects/managed/logs");
      return (await response.json()).lines;
    };
    const releaseReadinessAfterDeadline = async () => {
      jest.advanceTimersByTime(100);
      readinessResponse.resolve(offline());
      await setImmediate();
    };
    const launch = await request("/registry/projects/managed/launch", "POST");
    expect([launch.status, await launch.json()]).toMatchObject([
      202, { managed: { state: "starting" } },
    ]);
    jest.advanceTimersByTime(10);
    await readinessStarted.promise;

    await run({
      stop,
      managedStatus,
      logs,
      releaseReadinessAfterDeadline,
      terminationStarted: stopSignal.promise,
      exitChild,
    });
  } finally {
    readinessResponse.resolve(offline());
    if (child.exitCode === null) exitChild(0);
    try {
      await observatory?.close();
    } finally {
      jest.useRealTimers();
      kill.mockRestore();
      spawn.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  }
}

test("keeps the project stopped when startup expires while Stop waits for exit", async () => {
  await withPendingReadiness(async (project) => {
    const stop = project.stop();
    await project.terminationStarted;
    await project.releaseReadinessAfterDeadline();
    project.exitChild(0);

    const stopped = await stop;
    expect([stopped.status, await stopped.json()]).toMatchObject([
      200, { managed: { state: "stopped" } },
    ]);
    expect((await project.managedStatus()).state).toBe("stopped");
    expect(await project.logs()).toEqual([]);
  });
});

test("keeps the project stopped when the child exits before readiness returns", async () => {
  await withPendingReadiness(async (project) => {
    const stop = project.stop();
    await project.terminationStarted;
    project.exitChild(0);
    expect((await stop).status).toBe(200);

    await project.releaseReadinessAfterDeadline();
    expect((await project.managedStatus()).state).toBe("stopped");
    expect(await project.logs()).toEqual([]);
  });
});

test("keeps a natural exit after a late readiness reply", async () => {
  await withPendingReadiness(async (project) => {
    project.exitChild(7);
    await setImmediate();
    await project.releaseReadinessAfterDeadline();

    expect(await project.managedStatus()).toMatchObject({ state: "exited", exitCode: 7 });
    expect(await project.logs()).toEqual([]);
  });
});

test.each([
  { scenario: "without a Stop request", requestStop: false },
  { scenario: "when Stop arrives during timeout termination", requestStop: true },
])("reports startup failure $scenario", async ({ requestStop }) => {
  await withPendingReadiness(async (project) => {
    await project.releaseReadinessAfterDeadline();
    await project.terminationStarted;
    if (requestStop) expect((await project.stop()).status).toBe(409);
    project.exitChild(0);
    await setImmediate();

    expect((await project.managedStatus()).state).toBe("failed");
    expect(await project.logs()).toContain("[supervisor] Harness did not become live within 100ms");
  });
});
