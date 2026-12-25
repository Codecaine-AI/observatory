import { Data, Effect, Fiber, Schema } from "effect";

import type { ManagedProjectStatus } from "../wire";
import type { LivenessMonitor } from "./liveness";
import type {
  LoadedRegistry,
  ResolvedRegistryProject,
} from "./registry";
import { foreign, type ForeignFailure, runBackground, runPromise, runSync } from "./run";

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

const LauncherErrorCode = Schema.Literals(["unknown_project", "no_launch_command", "already_live", "already_starting", "not_managed", "stop_unconfirmed", "closed"])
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

/**
 * The first process of a launched group. It runs the command ($1), then stays until no other process of the
 * group is left, and ends with the command's exit code.
 *
 * Its helper reads Observatory's requests from stdin and signals its own group: `kill 0` names no id, so it
 * cannot reach another group, even when the system uses the id again. The helper ends when stdin closes.
 *
 * Both outlive SIGTERM, and the command gets the default action back. The helper, ps and sleep are children
 * of the first process, so it leaves them out of the count. After 10 failed tries of ps in a row, it ends.
 */
const GROUP_SCRIPT = `
exec 4<&0 </dev/null 3>&2 2>/dev/null
(
  trap '' HUP INT TERM
  unset TMOUT
  while read -r signal; do
    case "$signal" in TERM|KILL) kill -"$signal" 0 ;; esac
  done
) <&4 >/dev/null 3>&- 4<&- &
exec 4<&-
trap : HUP INT TERM
(exec /bin/sh -c "$1" 2>&3 3>&-)
code=$?
exec >/dev/null 3>&-
rounds=0 misses=0
trap 'rounds=0' HUP INT TERM
while :; do
  self= others=
  if list=$(exec /bin/ps -A -o pid= -o ppid= -o pgid= -o stat=); then
    while read -r pid parent group state; do
      [ "$group" = $$ ] || continue
      case "$pid:$parent:$state" in
        $$:*) self=1 ;;
        *:$$:*|*:Z*) ;;
        *) others=1 ;;
      esac
    done <<END
$list
END
  fi
  if [ -z "$self" ]; then
    misses=$((misses+1))
    [ $misses -lt 10 ] || exit $code
  elif [ -z "$others" ]; then
    exit $code
  else
    misses=0
  fi
  rounds=$((rounds+1))
  if [ $rounds -lt 5 ]; then /bin/sleep 0.1; else /bin/sleep 1; fi
done
`;

function spawnLaunchCommand(command: string, cwd: string, baseEnv: Record<string, string | undefined>) {
  const shellCommand =
    process.platform === "win32"
      ? [baseEnv.ComSpec ?? "cmd.exe", "/d", "/s", "/c", command]
      : ["/bin/sh", "-c", GROUP_SCRIPT, "observatory-launch", command];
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
    // The private pipe of GROUP_SCRIPT. The command itself reads /dev/null.
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

// LauncherProcess stays a TypeScript type: it is the type Bun.spawn returns.
type LauncherProcess = ReturnType<typeof spawnLaunchCommand>;

const spawnProcess = (command: string, cwd: string, env: Record<string, string | undefined>) =>
  Effect.try({ try: () => spawnLaunchCommand(command, cwd, env), catch: foreign("Bun.spawn") });

/** A child that a signal ended has a `signalCode` and no `exitCode`. */
const hasEnded = (child: LauncherProcess): boolean => child.exitCode !== null || child.signalCode != null;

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
    if (!record) return { state: "idle" };
    const { status, process: child } = record;
    // Once Bun has collected the first process, the system can give its id to another group.
    const leadsGroup = process.platform !== "win32" && child !== null && child.pid === status.pid && !hasEnded(child);
    return { ...status, ...(leadsGroup ? { leadsGroup } : {}) };
  }

  logsEffect(projectId: string): Effect.Effect<ProjectLogs, LauncherError> {
    return this.#record(projectId).pipe(Effect.map((record) => ({ projectId, lines: [...record.lines] })));
  }

  /** The captured output lines of a project. It throws a LauncherError for an unknown project. */
  logs(projectId: string): ProjectLogs {
    return runSync(this.logsEffect(projectId));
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

      yield* self.#terminate(record, child);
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
      const stopping = Effect.raceFirst(awaitExit(child), Effect.sleep(this.#stopGraceMs + 2 * GROUP_END_WAIT_MS));
      return [record.stopping ? stopping : this.stopEffect(projectId)];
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
      closeRequests(child);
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
      const stopped = yield* self.#terminate(record, child).pipe(
        Effect.as(true),
        // The run stays owned, so a later Stop can check the group again.
        Effect.catchTag("LauncherError", () => Effect.succeed(false)),
      );
      if (stopped && record.process === child) record.process = null;
      record.stopping = false;
      record.status = { state: "failed", ...(stopped ? {} : { pid: child.pid }), ...since(record.status) };
    });
  }

  /**
   * Stops the whole process group of a run: SIGTERM, then SIGKILL when a process is left after the grace
   * period. It succeeds only when the group is gone. The run counts as stopping until then.
   *
   * It asks the helper of GROUP_SCRIPT for each signal, and never signals an id itself. When the helper is
   * gone, no signal goes out, and Stop fails while any process has the group id.
   */
  #terminate(record: ProjectRecord, child: LauncherProcess): Effect.Effect<void, LauncherError> {
    const self = this;
    record.stopping = true;
    return Effect.gen(function* () {
      if (!hasEnded(child)) {
        yield* requestSignal(child, "TERM");
        yield* Effect.raceFirst(awaitExit(child), Effect.sleep(self.#stopGraceMs));
      }
      if (!hasEnded(child)) {
        yield* requestSignal(child, "KILL");
        yield* Effect.raceFirst(awaitExit(child), Effect.sleep(GROUP_END_WAIT_MS));
      }
      if (hasEnded(child)) closeRequests(child);
      // A killed process, or the helper, can stay in the group for a moment.
      for (let waitedMs = 0; groupExists(child); waitedMs += GROUP_END_POLL_MS) {
        if (waitedMs >= GROUP_END_WAIT_MS) {
          const message = `Process group ${child.pid} still has a process, and Observatory cannot signal it safely. It may not belong to this run. Check the group by hand, then stop the project again`;
          self.#appendLine(record, "supervisor", message);
          return yield* new LauncherError("stop_unconfirmed", message);
        }
        yield* Effect.sleep(GROUP_END_POLL_MS);
      }
    }).pipe(Effect.onError(() => Effect.sync(() => { record.stopping = false; })));
  }
}

const GROUP_END_POLL_MS = 20;
const GROUP_END_WAIT_MS = 1_000;

const isNoSuchProcess = (cause: unknown): boolean =>
  typeof cause === "object" && cause !== null && (cause as { code?: unknown }).code === "ESRCH";

/** Asks the helper in the child's group to signal that group. A request that finds no helper does nothing. */
const requestSignal = (child: LauncherProcess, signal: "TERM" | "KILL"): Effect.Effect<void> =>
  Effect.tryPromise({
    try: async () => {
      if (process.platform === "win32") return child.kill(`SIG${signal}`);
      await child.stdin.write(`${signal}\n`);
      await child.stdin.flush();
    },
    catch: foreign("signal request"),
  }).pipe(Effect.timeout(GROUP_END_WAIT_MS), Effect.ignore);

/** Closes the child's stdin, which ends the helper. */
const closeRequests = (child: LauncherProcess): void => {
  runBackground(Effect.ignore(Effect.tryPromise({ try: async () => child.stdin.end(), catch: foreign("child.stdin") })));
};

/** True while any process has the child's group id. Signal 0 reaches no process: it only asks. */
function groupExists(child: LauncherProcess): boolean {
  if (process.platform === "win32") return !hasEnded(child);
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (cause) {
    // Any other error, such as EPERM, means that the group exists.
    return !isNoSuchProcess(cause);
  }
}
