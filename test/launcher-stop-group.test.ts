import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createObservatoryApp, type ObservatoryApp } from "../src/server/app";
import type { ProjectLauncherOptions } from "../src/server/launcher";
import type { LoadedRegistry } from "../src/server/registry";

// Real short-lived shells. Each loop ends by itself after about 6 s, and cleanup signals a process only
// through a handle this file still holds, so no test signals a process it did not start.

const LOOP = "i=0; while [ $i -lt 60 ]; do sleep 0.1; i=$((i+1)); done";
/** Ignores SIGTERM, as do the sleeps it starts. */
const STUBBORN = `trap "" TERM; echo ready; ${LOOP}`;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "observatory-group-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function start(launchCommand: string, launcher: ProjectLauncherOptions = {}, directory = temporaryDirectory()) {
  const registry: LoadedRegistry = {
    path: join(directory, "registry.json"),
    directory,
    registryVersion: 1,
    projects: [{
      id: "harness",
      name: "Harness",
      kernelId: "harness",
      kernelRoot: directory,
      dbPath: join(directory, "trace.db"),
      catalogRoots: [],
      readApiBaseUrl: "http://harness.test",
      viewerBaseUrl: null,
      extensionPackage: null,
      launchCommand,
      autoLaunch: false,
      writable: true,
      manifest: null,
    }],
  };
  const app = createObservatoryApp(registry, {
    fetch: async () => new Response(null, { status: 503 }),
    startLiveness: false,
    autoLaunch: false,
    launcher: { startTimeoutMs: 20_000, initialPollDelayMs: 20, stopGraceMs: 300, ...launcher },
  });
  cleanups.push(() => app.close());
  return app;
}

const post = async (app: ObservatoryApp, action: "launch" | "stop") => {
  const response = await app.app.handle(new Request(`http://observatory/registry/projects/harness/${action}`, { method: "POST" }));
  return { status: response.status, body: (await response.json()) as { managed?: { state: string; pid?: number }; error?: string } };
};

const launch = async (app: ObservatoryApp): Promise<number> => (await post(app, "launch")).body.managed!.pid!;

/** The processes of a group that still run. A failed ps throws: it never counts as an empty group. */
function members(group: number): number[] {
  const { exitCode, stdout } = Bun.spawnSync(["/bin/ps", "-A", "-o", "pid=", "-o", "pgid=", "-o", "stat="]);
  if (exitCode !== 0 || stdout.length === 0) throw new Error(`ps failed with ${exitCode}`);
  return stdout.toString().trim().split("\n").flatMap((line) => {
    const [pid, processGroup, state] = line.trim().split(/\s+/);
    return Number(processGroup) === group && !state!.startsWith("Z") ? [Number(pid)] : [];
  });
}

async function until(what: string, condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

const logged = (app: ObservatoryApp, text: string) =>
  until(`the log line ${text}`, () => app.launcher.logs("harness").lines.some((line) => line.includes(text)));

/** Every signal this process sends by id, passed on to the real process.kill. A signal 0 only asks if the target exists. */
function recordSignals() {
  const sent: [number, string | number | undefined][] = [];
  const kill = process.kill.bind(process);
  const spy = spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (signal !== 0) sent.push([pid, signal]);
    return kill(pid, signal);
  });
  cleanups.push(() => spy.mockRestore());
  return sent;
}

/** A process that this test starts in a group of its own. It writes down each signal it can catch. */
async function outsider() {
  const file = join(temporaryDirectory(), "signals");
  const child = Bun.spawn(["/bin/sh", "-c", `trap 'echo signal >> "$0"' TERM INT HUP; : > "$0"; ${LOOP}`, file], {
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  cleanups.push(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });
  await until("the outsider", () => existsSync(file));
  return {
    pid: child.pid,
    untouched: () => child.exitCode === null && child.signalCode === null && readFileSync(file, "utf8") === "",
  };
}

describe("Stop and the process group of a run", () => {
  test.each([
    { scenario: "holds the output", command: `(${LOOP}) & echo up` },
    { scenario: "has its output elsewhere", command: `(${LOOP}) >/dev/null 2>&1 & echo up` },
    { scenario: "ignores SIGTERM", command: `sh -c '${STUBBORN}' & echo up` },
  ])("stops a child that outlives its leader and $scenario", async ({ command }) => {
    const app = start(command);
    const group = await launch(app);
    await logged(app, "up");
    await Bun.sleep(300);
    expect(members(group)).not.toEqual([]);

    expect(await post(app, "stop")).toMatchObject({ status: 200, body: { managed: { state: "stopped" } } });
    expect(members(group)).toEqual([]);
  });

  test("kills a child that ignores SIGTERM after the leader dies of it", async () => {
    const app = start(`cd . && sh -c '${STUBBORN}' && true`);
    const group = await launch(app);
    await logged(app, "ready");

    expect((await post(app, "stop")).status).toBe(200);
    expect(members(group)).toEqual([]);
  });

  test("a start that times out leaves no process of the group", async () => {
    const app = start(`sh -c '${STUBBORN}' & echo up`, { startTimeoutMs: 400 });
    const group = await launch(app);
    await logged(app, "ready");

    await until("the failed start", () => {
      const status = app.launcher.status("harness");
      return status.state === "failed" && status.pid === undefined && members(group).length === 0;
    });
  });

  test("sends SIGTERM, then SIGKILL, to the run and nothing to a process in another group", async () => {
    const other = await outsider();
    const sent = recordSignals();
    const app = start(`sh -c 'trap "echo got TERM" TERM; echo ready; ${LOOP}' & echo up`);
    const group = await launch(app);
    await logged(app, "ready");

    expect((await post(app, "stop")).status).toBe(200);
    expect(members(group)).toEqual([]);
    expect(app.launcher.logs("harness").lines).toContain("[stdout] got TERM");
    expect(sent).toEqual([]);
    expect(other.untouched()).toBe(true);
  });

  test("sends no signal when the run ended before Stop", async () => {
    const sent = recordSignals();
    const app = start("exit 3");
    await launch(app);
    await until("the exit", () => app.launcher.status("harness").state === "exited");

    expect(app.launcher.status("harness").exitCode).toBe(3);
    expect((await post(app, "stop")).status).toBe(409);
    expect(sent).toEqual([]);
  });

  test("answers 409 to a second Stop, during the first one and after it", async () => {
    const app = start(`sh -c '${STUBBORN}' & echo up`);
    const group = await launch(app);
    await logged(app, "ready");

    const answers = await Promise.all([post(app, "stop"), post(app, "stop")]);
    expect(answers.map((answer) => answer.status)).toEqual([200, 409]);
    expect((await post(app, "stop")).status).toBe(409);
    expect(members(group)).toEqual([]);
  });

  test("a server started after the launch does not own the run, and signals nothing", async () => {
    const before = start(`echo up; ${LOOP}`);
    const group = await launch(before);
    await logged(before, "up");
    const sent = recordSignals();
    const after = start("exit 0");

    expect((await post(after, "stop")).status).toBe(409);
    expect(sent).toEqual([]);
    expect(members(group)).not.toEqual([]);
  });
});

const managed = async (app: ObservatoryApp) => {
  const response = await app.app.handle(new Request("http://observatory/registry/projects"));
  return ((await response.json()) as { projects: { managed: { state: string; pid?: number; leadsGroup?: true } }[] }).projects[0]!.managed;
};

describe("Stop when the group may no longer be the run's", () => {
  /**
   * Ignores SIGTERM and runs until the file `release` exists. When the file `cut` holds the pid of its own
   * parent, it kills that parent once. The test writes the group id there, so only the first process of the
   * group can match. This shell is in the group, so no other process can have that pid.
   */
  const HELD = `trap "" TERM; echo ready; i=0 cut=; while [ ! -e release ] && [ $i -lt 80 ]; do
    if [ -z "$cut" ] && [ "$(cat cut 2>/dev/null)" = "$PPID" ]; then cut=1; kill -KILL $PPID; fi; sleep 0.1; i=$((i+1)); done`;

  test("reports it and signals nothing once the first process of the group is gone", async () => {
    const directory = temporaryDirectory();
    const app = start(HELD, {}, directory);
    const group = await launch(app);
    await logged(app, "ready");
    writeFileSync(join(directory, "cut"), String(group));
    await until("the end of the first process", () => !members(group).includes(group));
    await Bun.sleep(50);
    const sent = recordSignals();

    expect(await post(app, "stop")).toMatchObject({ status: 409, body: { error: expect.stringContaining("cannot signal it safely") } });
    expect(app.launcher.status("harness").state).toBe("starting");
    expect(members(group)).not.toEqual([]);

    writeFileSync(join(directory, "release"), "");
    await until("the end of the run", () => app.launcher.status("harness").state === "exited");
    expect(sent).toEqual([]);
  }, 20_000);

  test("sends no SIGKILL when the first process dies during Stop, and ends once the group is empty", async () => {
    const directory = temporaryDirectory();
    // The end of this run differs by system. On Linux its output pipes close while the first Stop still waits, so
    // only a second Stop ends it. On macOS it was seen to end by itself, but only once the group was empty.
    const app = start(`exec >ready 2>&1; ${HELD}`, { stopGraceMs: 1_500 }, directory);
    const group = await launch(app);
    const ready = join(directory, "ready");
    await until("the harness", () => existsSync(ready) && readFileSync(ready, "utf8") !== "");
    const sent = recordSignals();

    const stop = post(app, "stop");
    await Bun.sleep(200);
    writeFileSync(join(directory, "cut"), String(group));
    expect((await stop).status).toBe(409);
    // While a process lives, the run stays owned.
    for (let look = 0; look < 10; look++) {
      expect(app.launcher.status("harness").state).toBe("starting");
      expect(members(group)).not.toEqual([]);
      await Bun.sleep(50);
    }

    writeFileSync(join(directory, "release"), "");
    await until("the end of the group", () => members(group).length === 0);
    const second = await post(app, "stop");
    if (second.status === 409) {
      expect(second.body.error).toBe("Registry project harness is not owned by Observatory");
      expect(app.launcher.status("harness")).toMatchObject({ state: "exited", exitCode: 137 });
    } else {
      expect(second).toMatchObject({ status: 200, body: { managed: { state: "stopped" } } });
    }
    expect(members(group)).toEqual([]);
    expect(sent).toEqual([]);
  }, 20_000);

  test("the registry says that the pid leads the group only while the first process lives", async () => {
    const directory = temporaryDirectory();
    const app = start(HELD, {}, directory);
    expect((await managed(app)).leadsGroup).toBeUndefined();
    const group = await launch(app);
    await logged(app, "ready");
    expect(await managed(app)).toMatchObject({ pid: group, leadsGroup: true });
    // The first process is in the group that has its own pid as id: it leads it.
    expect(members(group)).toContain(group);

    writeFileSync(join(directory, "cut"), String(group));
    await until("the end of the first process", () => !members(group).includes(group));
    await Bun.sleep(50);
    expect(members(group)).not.toEqual([]);
    const orphaned = await managed(app);
    expect(orphaned.pid).toBe(group);
    expect(orphaned.leadsGroup).toBeUndefined();

    writeFileSync(join(directory, "release"), "");
    await until("the end of the run", () => app.launcher.status("harness").state === "exited");
    expect((await managed(app)).leadsGroup).toBeUndefined();
  }, 20_000);

  test("signals nothing when another process group has the id of an ended run", async () => {
    const other = await outsider();
    const app = start("exit 0");
    const open = new ReadableStream<Uint8Array>({ start() {} });
    const spawn = spyOn(Bun, "spawn").mockReturnValue({
      pid: other.pid,
      exitCode: null,
      signalCode: "SIGTERM",
      exited: Promise.resolve(143),
      stdin: { write: () => 0, flush: () => 0, end: () => 0 },
      stdout: open,
      stderr: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
    } as unknown as ReturnType<typeof Bun.spawn>);
    try {
      await launch(app);
    } finally {
      spawn.mockRestore();
    }
    const sent = recordSignals();

    expect((await post(app, "stop")).status).toBe(409);
    expect(sent).toEqual([]);
    expect(other.untouched()).toBe(true);
  });

  test("answers 409, and does not hang, when the run cannot be reached and does not end", async () => {
    const other = await outsider();
    const app = start("exit 0", { stopGraceMs: 100 });
    const broken = () => Promise.reject(Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
    const spawn = spyOn(Bun, "spawn").mockReturnValue({
      pid: other.pid,
      exitCode: null,
      signalCode: null,
      exited: new Promise(() => {}),
      stdin: { write: broken, flush: broken, end: broken },
      stdout: new ReadableStream<Uint8Array>({ start() {} }),
      stderr: new ReadableStream<Uint8Array>({ start() {} }),
    } as unknown as ReturnType<typeof Bun.spawn>);
    try {
      await launch(app);
    } finally {
      spawn.mockRestore();
    }
    const sent = recordSignals();

    expect((await post(app, "stop")).status).toBe(409);
    expect((await post(app, "stop")).body.error).toContain("cannot signal it safely");
    expect(sent).toEqual([]);
    expect(other.untouched()).toBe(true);
  });
});
