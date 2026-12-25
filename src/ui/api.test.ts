import { describe, expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";

import {
  fetchActions,
  fetchEngineRun,
  fetchEngineRuns,
  fetchObservatoryMode,
  fetchProjectLogs,
  fetchRegistryProjects,
  fetchTraceSessions,
  launchRegistryProject,
  stopRegistryProject,
} from "./api";

function devProxyOutage(): Response {
  return new Response('{"live":false}\n', {
    status: 503,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** The message of a request that must fail. */
const failureOf = <A, E extends { readonly message: string }>(request: Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.flip(request)).then((error) => error.message);

it("an action log request reports a proxy outage without blaming the harness", async () => {
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  fetchSpy.mockResolvedValue(Response.json({ live: false }, { status: 503 }));

  const message = await failureOf(fetchActions({}));
  expect(message).toMatch(/\S/);
  expect(message).not.toMatch(/harness not running/i);
});

it("a project trace request reports an offline harness", async () => {
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  fetchSpy.mockResolvedValue(Response.json({ live: false }, { status: 503 }));

  expect(await failureOf(fetchTraceSessions("example"))).toMatch(/harness not running/i);
});

it("the Runs list and detail identify an Observatory API outage", async () => {
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  fetchSpy.mockResolvedValueOnce(devProxyOutage()).mockResolvedValueOnce(devProxyOutage());

  const messages = await Promise.all([failureOf(fetchEngineRuns), failureOf(fetchEngineRun("archon", "example"))]);
  expect(messages).toEqual([expect.stringMatching(/Observatory API/i), expect.stringMatching(/Observatory API/i)]);
});

it.each([
  ["registry list", () => failureOf(fetchRegistryProjects)],
  ["project Start", () => failureOf(launchRegistryProject("example"))],
  ["project Stop", () => failureOf(stopRegistryProject("example"))],
  ["project Logs", () => failureOf(fetchProjectLogs("example"))],
] as const)("%s identifies an Observatory API outage", async (_operation, failure) => {
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  fetchSpy.mockResolvedValueOnce(devProxyOutage());

  expect(await failure()).toMatch(/Observatory API/i);
});

it("the registry read keeps leadsGroup only when it is true", async () => {
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  const project = (id: string, leadsGroup: unknown) => ({ id, name: id, managed: { state: "running", pid: 42, leadsGroup } });
  fetchSpy.mockResolvedValue(Response.json({ projects: [project("leads", true), project("text", "true"), project("false", false)] }));

  const projects = await Effect.runPromise(fetchRegistryProjects);
  expect(projects.map(({ managed }) => managed)).toEqual([
    { state: "running", pid: 42, leadsGroup: true },
    { state: "running", pid: 42 },
    { state: "running", pid: 42 },
  ]);
});

describe("the mode read", () => {
  it.each([
    [{ mode: "server" }, "server"],
    [{ mode: "local" }, "local"],
    // An older API names no mode: it is local.
    [{ status: "ok" }, "local"],
    [{ mode: "unknown" }, "local"],
  ] as const)("reads %j as %s", async (payload, mode) => {
    using fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValue(Response.json(payload));

    expect(await Effect.runPromise(fetchObservatoryMode)).toBe(mode);
  });

  it("fails on an answer that is not OK, and on an OK answer that is not JSON", async () => {
    using fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(new Response("Bad Gateway", { status: 502 })).mockResolvedValueOnce(new Response("not JSON"));

    expect(await failureOf(fetchObservatoryMode)).toBe("Request failed (502).");
    expect(await failureOf(fetchObservatoryMode)).toMatch(/\S/);
  });
});
