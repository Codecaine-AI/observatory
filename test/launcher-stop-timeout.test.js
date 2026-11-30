import { expect, jest, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";

import { createObservatoryApp } from "../src/server/app";
import { loadRegistry } from "../src/server/registry";

test("keeps the project stopped when startup expires while Stop waits for exit", async () => {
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
  const kill = spyOn(process, "kill").mockImplementation(() => {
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
    const launch = await request("/registry/projects/managed/launch", "POST");
    expect([launch.status, await launch.json()]).toMatchObject([
      202, { managed: { state: "starting" } },
    ]);
    jest.advanceTimersByTime(10);
    await readinessStarted.promise;

    const stop = request("/registry/projects/managed/stop", "POST");
    await stopSignal.promise;
    jest.advanceTimersByTime(100);
    readinessResponse.resolve(offline());
    // Let the readiness response reach Observatory while the child is still alive.
    await setImmediate();
    exitChild(0);

    const stopped = await stop;
    expect([stopped.status, await stopped.json()]).toMatchObject([
      200, { managed: { state: "stopped" } },
    ]);
    const projects = await request("/registry/projects");
    const { projects: [project] } = await projects.json();
    expect(project.managed.state).toBe("stopped");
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
});
