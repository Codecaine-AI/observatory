import type { ManagedProjectStatus } from "../wire";
import type { LivenessMonitor } from "./liveness";
import type {
  LoadedRegistry,
  ResolvedRegistryProject,
} from "./registry";
import { Schema } from "effect"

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
  maxLogLines: Schema.mutableKey(Schema.optionalKey(Schema.Number))
})
export type ProjectLauncherOptions = typeof ProjectLauncherOptions.Type

const LauncherErrorCode = Schema.Literals(["unknown_project", "no_launch_command", "already_live", "already_starting", "not_managed", "closed"])
type LauncherErrorCode = typeof LauncherErrorCode.Type

export class LauncherError extends Error {
  constructor(
    readonly code: LauncherErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LauncherError";
  }
}

function spawnLaunchCommand(command: string, cwd: string) {
  const shellCommand =
    process.platform === "win32"
      ? [Bun.env.ComSpec ?? "cmd.exe", "/d", "/s", "/c", command]
      : ["/bin/sh", "-c", command];
  const env = { ...process.env };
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

// TODO(port:S-ALIAS) LauncherProcess stays a TypeScript type: it uses the generic type `ReturnType<typeof spawnLaunchCommand>`.
type LauncherProcess = ReturnType<typeof spawnLaunchCommand>;

// TODO(port:S-STRUCT) ProjectRecord stays a TypeScript type: it uses the imported type ResolvedRegistryProject.
interface ProjectRecord {
  readonly project: ResolvedRegistryProject;
  status: ManagedProjectStatus;
  process: LauncherProcess | null;
  stopping: boolean;
  lines: string[];
}

/**
 * Starts and supervises registered harness processes without ever taking
 * ownership of a process that was already serving the project's health URL.
 *
 * launchCommand is an opaque shell command. It runs in a non-login system
 * shell with cwd set to the directory containing registry.json, so relative
 * paths use the same base as the registry's other path-like fields.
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

  logs(projectId: string): ProjectLogs {
    const record = this.#record(projectId);
    return { projectId, lines: [...record.lines] };
  }

  owns(projectId: string): boolean {
    return this.#records.get(projectId)?.process != null;
  }

  // TODO(port:A-CALLBACK): ProjectLauncher.start: it uses `#waitUntilLive` where the rule cannot yield an Effect, and a runner must not run inside an Effect
  async start(projectId: string): Promise<ManagedProjectStatus> {
    if (this.#closed) {
      throw new LauncherError("closed", "Project launcher is closed");
    }
    const record = this.#record(projectId);
    const { project } = record;
    if (!project.launchCommand) {
      throw new LauncherError(
        "no_launch_command",
        `Registry project ${projectId} has no launchCommand`,
      );
    }
    if (record.status.state === "starting") {
      throw new LauncherError(
        "already_starting",
        `Registry project ${projectId} is already starting`,
      );
    }
    if (record.process) {
      throw new LauncherError(
        "already_live",
        `Registry project ${projectId} is already managed by Observatory`,
      );
    }
    // Mark before the preflight probe so concurrent requests cannot both spawn.
    const previousStatus = record.status;
    record.status = { state: "starting" };
    const preflight = await this.#liveness.probe(project);
    if (preflight.live) {
      record.status = previousStatus;
      throw new LauncherError(
        "already_live",
        `Registry project ${projectId} is already live outside Observatory`,
      );
    }
    if (this.#closed) {
      record.status = { state: "idle" };
      throw new LauncherError("closed", "Project launcher is closed");
    }

    record.lines = [];
    record.stopping = false;
    const startedAt = new Date().toISOString();
    let child: LauncherProcess;
    try {
      child = spawnLaunchCommand(project.launchCommand, this.#registryDirectory);
    } catch (error) {
      this.#appendLine(record, "supervisor", `Launch failed: ${String(error)}`);
      record.status = { state: "failed", startedAt };
      return { ...record.status };
    }

    record.process = child;
    record.status = { state: "starting", pid: child.pid, startedAt };
    const stdoutCapture = this.#captureStream(record, "stdout", child.stdout);
    const stderrCapture = this.#captureStream(record, "stderr", child.stderr);
    void this.#watchExit(
      record,
      child,
      stdoutCapture,
      stderrCapture,
    );
    void this.#waitUntilLive(record, child);
    return { ...record.status };
  }

  // TODO(port:A-CALLBACK): ProjectLauncher.stop: it uses `#terminate` where the rule cannot yield an Effect, and a runner must not run inside an Effect
  async stop(projectId: string): Promise<ManagedProjectStatus> {
    const record = this.#record(projectId);
    const child = record.process;
    if (!child || record.stopping) {
      throw new LauncherError(
        "not_managed",
        `Registry project ${projectId} is not owned by Observatory`,
      );
    }

    record.stopping = true;
    await this.#terminate(child);
    if (record.process === child) record.process = null;
    record.stopping = false;
    record.status = {
      state: "stopped",
      startedAt: record.status.startedAt,
    };
    this.#liveness.markOffline(projectId);
    return { ...record.status };
  }

  autoLaunch(): void {
    for (const { project } of this.#records.values()) {
      if (!project.autoLaunch) continue;
      void this.start(project.id).catch((error: unknown) => {
        // An already-live harness is the expected no-double-launch path.
        if (error instanceof LauncherError && error.code === "already_live") {
          return;
        }
        const record = this.#record(project.id);
        this.#appendLine(
          record,
          "supervisor",
          `Auto-launch failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        record.status = {
          state: "failed",
          startedAt: record.status.startedAt,
        };
      });
    }
  }

  // TODO(port:A-CALLBACK): ProjectLauncher.stopAll: it uses `stop` where the rule cannot yield an Effect, and a runner must not run inside an Effect
  async stopAll(): Promise<void> {
    if (this.#stopAllPromise) return this.#stopAllPromise;
    this.#closed = true;
    // TODO(port:A-CALLBACK): callback: it uses `stop` where the rule cannot yield an Effect, and a runner must not run inside an Effect
    this.#stopAllPromise = (async () => {
      const stops: Promise<unknown>[] = [];
      for (const [projectId, record] of this.#records) {
        if (!record.process) continue;
        if (record.stopping) {
          stops.push(record.process.exited);
          continue;
        }
        stops.push(this.stop(projectId));
      }
      await Promise.allSettled(stops);
    })();
    return this.#stopAllPromise;
  }

  #record(projectId: string): ProjectRecord {
    const record = this.#records.get(projectId);
    if (!record) {
      throw new LauncherError(
        "unknown_project",
        `Registry project ${projectId} not found`,
      );
    }
    return record;
  }

  // TODO(port:A-CALLBACK): ProjectLauncher.#captureStream: it awaits or throws inside `try`, and a failed `yield*` never reaches `catch` or `finally`
  async #captureStream(
    record: ProjectRecord,
    source: "stdout" | "stderr",
    stream: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? "";
        for (const line of lines) this.#appendLine(record, source, line);
      }
      pending += decoder.decode();
      if (pending.length > 0) this.#appendLine(record, source, pending);
    } catch (error) {
      this.#appendLine(record, "supervisor", `Log capture failed: ${String(error)}`);
    } finally {
      reader.releaseLock();
    }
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

  // TODO(port:A-CALLBACK): ProjectLauncher.#watchExit: convertible: no await or throw in try, no runner in reach, no returned Promise
  async #watchExit(
    record: ProjectRecord,
    child: LauncherProcess,
    stdoutCapture: Promise<void>,
    stderrCapture: Promise<void>,
  ): Promise<void> {
    const exitCode = await child.exited;
    await Promise.allSettled([stdoutCapture, stderrCapture]);
    if (record.process !== child || record.stopping) return;
    record.process = null;
    record.status = {
      state: "exited",
      exitCode,
      startedAt: record.status.startedAt,
    };
    this.#liveness.markOffline(record.project.id);
  }

  // TODO(port:A-CALLBACK): ProjectLauncher.#waitUntilLive: it uses `#terminate` where the rule cannot yield an Effect, and a runner must not run inside an Effect
  async #waitUntilLive(
    record: ProjectRecord,
    child: LauncherProcess,
  ): Promise<void> {
    const deadline = Date.now() + this.#startTimeoutMs;
    let delayMs = this.#initialPollDelayMs;
    const canContinueStartup = () =>
      record.process === child
      && record.status.state === "starting"
      && !record.stopping;

    while (Date.now() < deadline && canContinueStartup()) {
      await sleep(delayMs);
      if (!canContinueStartup()) return;
      const state = await this.#liveness.probe(record.project);
      if (!canContinueStartup()) return;
      if (state.live) {
        record.status = {
          state: "running",
          pid: child.pid,
          startedAt: record.status.startedAt,
        };
        return;
      }
      delayMs = Math.min(delayMs * 2, this.#maxPollDelayMs);
    }

    if (!canContinueStartup()) return;
    this.#appendLine(
      record,
      "supervisor",
      `Harness did not become live within ${this.#startTimeoutMs}ms`,
    );
    record.status = {
      state: "failed",
      startedAt: record.status.startedAt,
    };
    record.stopping = true;
    await this.#terminate(child);
    if (record.process === child) record.process = null;
    record.stopping = false;
    record.status = {
      state: "failed",
      startedAt: record.status.startedAt,
    };
  }

  // TODO(port:A-CALLBACK): ProjectLauncher.#terminate: convertible: no await or throw in try, no runner in reach, no returned Promise
  async #terminate(child: LauncherProcess): Promise<void> {
    if (child.exitCode !== null) return;
    signalOwnedProcessGroup(child, "SIGTERM");
    const exited = await waitForExit(child, this.#stopGraceMs);
    if (!exited && child.exitCode === null) {
      signalOwnedProcessGroup(child, "SIGKILL");
      await child.exited;
    }
  }
}

function signalOwnedProcessGroup(
  child: LauncherProcess,
  signal: NodeJS.Signals,
): void {
  try {
    if (process.platform !== "win32") {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

// TODO(port:A-FN): waitForExit: convertible: no await or throw in try, no runner in reach, no returned Promise
async function waitForExit(
  child: LauncherProcess,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  const exited = child.exited.then(() => true as const);
  const result = await Promise.race([exited, timeout]);
  if (timer) clearTimeout(timer);
  return result;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref?.();
  });
}
