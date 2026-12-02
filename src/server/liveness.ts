import { Effect, Fiber, Schedule, Schema } from "effect";

import type { ResolvedRegistryProject } from "./registry";
import { foreign, runBackground, runPromise } from "./run";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export const ProjectLiveness = Schema.Struct({
  live: Schema.mutableKey(Schema.Boolean),
  checkedAt: Schema.mutableKey(Schema.NullOr(Schema.String))
})
export type ProjectLiveness = typeof ProjectLiveness.Type

// FetchLike stays a TypeScript type: a function type has no Schema.
export interface LivenessMonitorOptions {
  fetch?: FetchLike;
  intervalMs?: number;
  timeoutMs?: number;
}

export class LivenessMonitor {
  readonly #states = new Map<string, ProjectLiveness>();
  readonly #fetch: FetchLike;
  readonly #intervalMs: number;
  readonly #timeoutMs: number;
  #poll: Fiber.Fiber<unknown> | null = null;

  constructor(
    readonly projects: ResolvedRegistryProject[],
    options: LivenessMonitorOptions = {},
  ) {
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#intervalMs = options.intervalMs ?? 5_000;
    this.#timeoutMs = options.timeoutMs ?? 800;
    for (const project of projects) {
      this.#states.set(project.id, { live: false, checkedAt: null });
    }
  }

  state(projectId: string): ProjectLiveness {
    return this.#states.get(projectId) ?? { live: false, checkedAt: null };
  }

  markOffline(projectId: string): void {
    this.#recordObservation({ id: projectId }, false);
  }

  #recordObservation(project: { id: string }, live: boolean): ProjectLiveness {
    const state = { live, checkedAt: new Date().toISOString() };
    this.#states.set(project.id, state);
    return state;
  }

  /**
   * GETs the project's /health. Live means a 2xx answer within the timeout;
   * any failure, a timeout included, means offline. It never fails.
   */
  probeEffect(project: ResolvedRegistryProject): Effect.Effect<ProjectLiveness> {
    const baseUrl = project.readApiBaseUrl;
    if (!baseUrl) {
      return Effect.sync(() => this.#recordObservation(project, false));
    }
    return Effect.tryPromise({
      // The timeout interrupts the probe, and the interruption aborts the fetch.
      try: (signal) =>
        this.#fetch(new URL("/health", baseUrl), {
          method: "GET",
          signal,
          headers: { accept: "application/json" },
        }),
      catch: foreign("liveness probe"),
    }).pipe(
      Effect.timeout(this.#timeoutMs),
      Effect.map((response) => response.ok),
      Effect.orElseSucceed(() => false),
      Effect.map((live) => this.#recordObservation(project, live)),
    );
  }

  probeAllEffect(): Effect.Effect<Map<string, ProjectLiveness>> {
    return Effect.forEach(this.projects, (project) => this.probeEffect(project), {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.map(() => new Map(this.#states)));
  }

  probe(project: ResolvedRegistryProject): Promise<ProjectLiveness> {
    return runPromise(this.probeEffect(project));
  }

  probeAll(): Promise<Map<string, ProjectLiveness>> {
    return runPromise(this.probeAllEffect());
  }

  /** Probes every project now, then every `intervalMs`, until `stop`. */
  start(): void {
    if (this.#poll) return;
    this.#poll = runBackground(
      this.probeAllEffect().pipe(Effect.repeat(Schedule.spaced(this.#intervalMs))),
    );
  }

  stop(): void {
    if (!this.#poll) return;
    runBackground(Fiber.interrupt(this.#poll));
    this.#poll = null;
  }
}
