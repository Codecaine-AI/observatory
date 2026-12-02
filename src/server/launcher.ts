import { Data, Effect, Fiber, Schema } from "effect";

import type { ManagedProjectStatus } from "../wire";
import type { LivenessMonitor } from "./liveness";
import type {
  LoadedRegistry,
  ResolvedRegistryProject,
} from "./registry";
import { foreign, type ForeignFailure, runBackground, runPromise, runSync } from "./run";

export type { ManagedProjectState, ManagedProjectStatus } from "../wire";

const ProjectLogs = Schema.Struct({
  projectId: Schema.mutableKey(Schema.String),
  lines: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String)))
})
type ProjectLogs = typeof ProjectLogs.Type

export const ProjectLauncherOptions = Schema.Struct({
  startTimeoutMs: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  initialPollDelayMs: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  maxPollDelayMs: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  stopGraceMs: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  maxLogLines: Schema.mutableKey(Schema.optionalKey(Schema.Number)),
  /** The environment a launched harness inherits, before the listener variables are removed. Default: this process's. */
  env: Schema.mutableKey(Schema.optionalKey(Schema.Record(Schema.String, Schema.UndefinedOr(Schema.String))))
})
export type ProjectLauncherOptions = typeof ProjectLauncherOptions.Type

const LauncherErrorCode = Schema.Literals(["unknown_project", "no_launch_command", "already_live", "already_starting", "not_managed", "closed"])
type LauncherErrorCode = typeof LauncherErrorCode.Type

/** A launch, stop or logs request the launcher refuses. `code` picks the HTTP status. */
export class LauncherError extends Data.TaggedError("LauncherError")<{
  readonly code: LauncherErrorCode;
  readonly message: string;
}> {
  constructor(code: LauncherErrorCode, message: string) {
    super({ code, message });
  }
}

function spawnLaunchCommand(command: string, cwd: string, baseEnv: Record<string, string | undefined>) {
  const shellCommand =
    process.platform === "win32"
      ? [baseEnv.ComSpec ?? "cmd.exe", "/d", "/s", "/c", command]
      : ["/bin/sh", "-c", command];
  const env = { ...baseEnv };
  // Strip exactly the generic listener controls PORT, HOST, and HOSTNAME so
  // Observatory's own bind settings cannot redirect a supervised harness.
  // Registry commands should set a project-specific variable or an inline
  // assignment when they need to override a harness's default listener.
  for (const name of ["PORT", "HOST", "HOSTNAME"] as const) delete env[name];
  return Bun.spawn(shellCommand, {
    cwd,
    detached: true,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

// LauncherProcess stays a TypeScript type: it is the type Bun.spawn returns.
type LauncherProcess = ReturnType<typeof spawnLaunchCommand>;

const spawnProcess = (command: string, cwd: string, env: Record<string, string | undefined>) =>
  Effect.try({ try: () => spawnLaunchCommand(command, cwd, env), catch: foreign("Bun.spawn") });

/** The exit code of a child. `exited` never rejects, so a rejection is a defect. */
const awaitExit = (child: LauncherProcess) =>
  Effect.tryPromise({ try: () => child.exited, catch: foreign("child.exited") }).pipe(Effect.orDie);

// ProjectRecord stays a TypeScript type: it holds the Bun process handle.
interface ProjectRecord {
  readonly project: ResolvedRegistryProject;
  status: ManagedProjectStatus;
  process: LauncherProcess | null;
  stopping: boolean;
  lines: string[];
}

/** The `startedAt` of a status, as a field to spread, or nothing. */
const since = (status: ManagedProjectStatus): { startedAt?: string } =>
  status.startedAt === undefined ? {} : { startedAt: status.startedAt };

/**
 * Starts and supervises registered harness processes without ever taking
 * ownership of a process that was already serving the project's health URL.
 *
 * launchCommand is an opaque shell command. It runs in a non-login system
 * shell with cwd set to the directory containing registry.json, so relative
 * paths use the same base as the registry's other path-like fields.
 *
 * Each method has an Effect form for the routes and a Promise facade for the
 * hosts and tests. The output capture, the exit watch and the startup poll of
 * a launched harness run as detached fibers.
 */
export class ProjectLauncher {
  readonly #records = new Map<string, ProjectRecord>();
  readonly #registryDirectory: string;
  readonly #liveness: LivenessMonitor;
  readonly #startTimeoutMs: number;
  readonly #initialPollDelayMs: number;
  readonly #maxPollDelayMs: number;
  readonly #stopGraceMs: number;
  readonly #maxLogLines: number;
  readonly #env: Record<string, string | undefined>;
  #closed = false;
  #stopAllPromise: Promise<void> | null = null;

  constructor(
    registry: LoadedRegistry,
    liveness: LivenessMonitor,
    options: ProjectLauncherOptions = {},
  ) {
    this.#registryDirectory = registry.directory;
    this.#liveness = liveness;
    this.#startTimeoutMs = options.startTimeoutMs ?? 15_000;
    this.#initialPollDelayMs = options.initialPollDelayMs ?? 100;
    this.#maxPollDelayMs = options.maxPollDelayMs ?? 1_000;
    this.#stopGraceMs = options.stopGraceMs ?? 2_000;
    this.#maxLogLines = options.maxLogLines ?? 200;
    this.#env = options.env ?? process.env;

    for (const project of registry.projects) {
      this.#records.set(project.id, {
        project,
        status: { state: "idle" },
        process: null,
        stopping: false,
        lines: [],
      });
    }
  }

  status(projectId: string): ManagedProjectStatus {
    const record = this.#records.get(projectId);
    return record ? { ...record.status } : { state: "idle" };
  }

  logsEffect(projectId: string): Effect.Effect<ProjectLogs, LauncherError> {
    return this.#record(projectId).pipe(Effect.map((record) => ({ projectId, lines: [...record.lines] })));
  }

  /** The captured output lines of a project. It throws a LauncherError for an unknown project. */
  logs(projectId: string): ProjectLogs {
    return runSync(this.logsEffect(projectId));
  }

  owns(projectId: string): boolean {
    return this.#records.get(projectId)?.process != null;
  }

  startEffect(projectId: string): Effect.Effect<ManagedProjectStatus, LauncherError> {
    const self = this;
    return Effect.gen(function* () {
      if (self.#closed) {
        return yield* new LauncherError("closed", "Project launcher is closed");
      }
      const record = yield* self.#record(projectId);
      const { project } = record;
      const launchCommand = project.launchCommand;
      if (!launchCommand) {
        return yield* new LauncherError(
          "no_launch_command",
          `Registry project ${projectId} has no launchCommand`,
        );
      }
      if (record.status.state === "starting") {
        return yield* new LauncherError(
          "already_starting",
          `Registry project ${projectId} is already starting`,
        );
      }
      if (record.process) {
        return yield* new LauncherError(
          "already_live",
          `Registry project ${projectId} is already managed by Observatory`,
        );
      }
      // Mark before the preflight probe so concurrent requests cannot both spawn.
      const previousStatus = record.status;
      record.status = { state: "starting" };
      const preflight = yield* self.#liveness.probeEffect(project);
      if (preflight.live) {
        record.status = previousStatus;
        return yield* new LauncherError(
          "already_live",
          `Registry project ${projectId} is already live outside Observatory`,
        );
      }
      if (self.#closed) {
        record.status = { state: "idle" };
        return yield* new LauncherError("closed", "Project launcher is closed");
      }

      record.lines = [];
      record.stopping = false;
      const startedAt = new Date().toISOString();
      const child = yield* spawnProcess(launchCommand, self.#registryDirectory, self.#env).pipe(
        Effect.map((spawned): LauncherProcess | null => spawned),
        Effect.catchTag("ForeignFailure", ({ cause }) =>
          Effect.sync(() => {
            self.#appendLine(record, "supervisor", `Launch failed: ${String(cause)}`);
            record.status = { state: "failed", startedAt };
            return null;
          }),
        ),
      );
      if (child === null) return { ...record.status };

      record.process = child;
      record.status = { state: "starting", pid: child.pid, startedAt };
      const stdoutCapture = yield* Effect.forkDetach(self.#captureStream(record, "stdout", child.stdout));
      const stderrCapture = yield* Effect.forkDetach(self.#captureStream(record, "stderr", child.stderr));
      yield* Effect.forkDetach(self.#watchExit(record, child, stdoutCapture, stderrCapture));
      yield* Effect.forkDetach(self.#waitUntilLive(record, child));
      return { ...record.status };
    });
  }

  start(projectId: string): Promise<ManagedProjectStatus> {
    return runPromise(this.startEffect(projectId));
  }

  stopEffect(projectId: string): Effect.Effect<ManagedProjectStatus, LauncherError | ForeignFailure> {
    const self = this;
    return Effect.gen(function* () {
      const record = yield* self.#record(projectId);
      const child = record.process;
      if (!child || record.stopping) {
        return yield* new LauncherError(
          "not_managed",
          `Registry project ${projectId} is not owned by Observatory`,
        );
      }

      record.stopping = true;
      yield* self.#terminate(child);
      if (record.process === child) record.process = null;
      record.stopping = false;
      record.status = { state: "stopped", ...since(record.status) };
      self.#liveness.markOffline(projectId);
      return { ...record.status };
    });
  }

  stop(projectId: string): Promise<ManagedProjectStatus> {
    return runPromise(this.stopEffect(projectId));
  }

  /** Starts each project flagged autoLaunch, in the background. */
  autoLaunch(): void {
    for (const { project } of this.#records.values()) {
      if (!project.autoLaunch) continue;
      runBackground(
        this.startEffect(project.id).pipe(
          Effect.catchTag("LauncherError", (error) =>
            Effect.sync(() => {
              // An already-live harness is the expected no-double-launch path.
              if (error.code === "already_live") return;
              const record = this.#records.get(project.id);
              if (!record) return;
              this.#appendLine(record, "supervisor", `Auto-launch failed: ${error.message}`);
              record.status = { state: "failed", ...since(record.status) };
            }),
          ),
        ),
      );
    }
  }

  /** Closes the launcher and stops every harness it owns. A second call returns the first call's Promise. */
  stopAll(): Promise<void> {
    if (this.#stopAllPromise) return this.#stopAllPromise;
    this.#closed = true;
    const stops = [...this.#records].flatMap(([projectId, record]) => {
      const child = record.process;
      if (!child) return [];
      return [record.stopping ? awaitExit(child) : this.stopEffect(projectId)];
    });
    this.#stopAllPromise = runPromise(
      Effect.forEach(stops, (stop) => Effect.ignore(stop), { concurrency: "unbounded", discard: true }),
    );
    return this.#stopAllPromise;
  }

  #record(projectId: string): Effect.Effect<ProjectRecord, LauncherError> {
    const record = this.#records.get(projectId);
    return record
      ? Effect.succeed(record)
      : Effect.fail(new LauncherError("unknown_project", `Registry project ${projectId} not found`));
  }

  #captureStream(
    record: ProjectRecord,
    source: "stdout" | "stderr",
    stream: ReadableStream<Uint8Array>,
  ): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      const readAll = Effect.gen(function* () {
        while (true) {
          const { done, value } = yield* Effect.tryPromise({ try: () => reader.read(), catch: foreign(`${source} stream`) });
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          const lines = pending.split(/\r?\n/);
          pending = lines.pop() ?? "";
          for (const line of lines) self.#appendLine(record, source, line);
        }
        pending += decoder.decode();
        if (pending.length > 0) self.#appendLine(record, source, pending);
      });
      yield* readAll.pipe(
        Effect.catchTag("ForeignFailure", ({ cause }) =>
          Effect.sync(() => self.#appendLine(record, "supervisor", `Log capture failed: ${String(cause)}`)),
        ),
        Effect.ensuring(Effect.sync(() => reader.releaseLock())),
      );
    });
  }

  #appendLine(
    record: ProjectRecord,
    source: "stdout" | "stderr" | "supervisor",
    line: string,
  ): void {
    record.lines.push(`[${source}] ${line}`);
    if (record.lines.length > this.#maxLogLines) {
      record.lines.splice(0, record.lines.length - this.#maxLogLines);
    }
  }

  #watchExit(
    record: ProjectRecord,
    child: LauncherProcess,
    stdoutCapture: Fiber.Fiber<void>,
    stderrCapture: Fiber.Fiber<void>,
  ): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      const exitCode = yield* awaitExit(child);
      yield* Fiber.join(stdoutCapture);
      yield* Fiber.join(stderrCapture);
      if (record.process !== child || record.stopping) return;
      record.process = null;
      record.status = { state: "exited", exitCode, ...since(record.status) };
      self.#liveness.markOffline(record.project.id);
    });
  }

  /** Polls the project's health with a growing delay until it is live, it exits, or the start times out. */
  #waitUntilLive(
    record: ProjectRecord,
    child: LauncherProcess,
  ): Effect.Effect<void, ForeignFailure> {
    const self = this;
    return Effect.gen(function* () {
      const deadline = Date.now() + self.#startTimeoutMs;
      let delayMs = self.#initialPollDelayMs;
      const canContinueStartup = () =>
        record.process === child
        && record.status.state === "starting"
        && !record.stopping;

      while (Date.now() < deadline && canContinueStartup()) {
        yield* Effect.sleep(delayMs);
        if (!canContinueStartup()) return;
        const state = yield* self.#liveness.probeEffect(record.project);
        if (!canContinueStartup()) return;
        if (state.live) {
          record.status = { state: "running", pid: child.pid, ...since(record.status) };
          return;
        }
        delayMs = Math.min(delayMs * 2, self.#maxPollDelayMs);
      }

      if (!canContinueStartup()) return;
      self.#appendLine(
        record,
        "supervisor",
        `Harness did not become live within ${self.#startTimeoutMs}ms`,
      );
      record.status = { state: "failed", ...since(record.status) };
      record.stopping = true;
      yield* self.#terminate(child);
      if (record.process === child) record.process = null;
      record.stopping = false;
      record.status = { state: "failed", ...since(record.status) };
    });
  }

  /** SIGTERM to the child's process group, then SIGKILL when it has not exited within the grace period. */
  #terminate(child: LauncherProcess): Effect.Effect<void, ForeignFailure> {
    const self = this;
    return Effect.gen(function* () {
      if (child.exitCode !== null) return;
      yield* signalOwnedProcessGroup(child, "SIGTERM");
      const exited = yield* Effect.raceFirst(
        awaitExit(child).pipe(Effect.as(true)),
        Effect.sleep(self.#stopGraceMs).pipe(Effect.as(false)),
      );
      if (!exited && child.exitCode === null) {
        yield* signalOwnedProcessGroup(child, "SIGKILL");
        yield* awaitExit(child);
      }
    });
  }
}

const isNoSuchProcess = (cause: unknown): boolean =>
  typeof cause === "object" && cause !== null && (cause as { code?: unknown }).code === "ESRCH";

/** Signals the child's process group (the child is detached, so it leads one). A group that is gone is fine. */
function signalOwnedProcessGroup(
  child: LauncherProcess,
  signal: NodeJS.Signals,
): Effect.Effect<void, ForeignFailure> {
  return Effect.try({
    try: () => {
      if (process.platform !== "win32") {
        process.kill(-child.pid, signal);
      } else {
        child.kill(signal);
      }
    },
    catch: foreign("process.kill"),
  }).pipe(
    Effect.catchIf(
      (failure) => isNoSuchProcess(failure.cause),
      () => Effect.void,
    ),
  );
}
