import { expect, spyOn, test } from "bun:test";

import {
  fetchActions,
  fetchEngineRun,
  fetchEngineRuns,
  fetchProjectLogs,
  fetchRegistryProjects,
  fetchTraceSessions,
  launchRegistryProject,
  stopRegistryProject,
} from "../src/ui/api";

function devProxyOutage(): Response {
  return new Response('{"live":false}\n', {
    status: 503,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

test("an action log request reports a proxy outage without blaming the harness", async () => {
  using fetchSpy = spyOn(globalThis, "fetch");
  fetchSpy.mockResolvedValue(Response.json({ live: false }, { status: 503 }));

  const read = fetchActions({});
  await expect(read).rejects.toThrow(/\S/);
  await expect(read).rejects.not.toThrow(/harness not running/i);
});

test("a project trace request reports an offline harness", async () => {
  using fetchSpy = spyOn(globalThis, "fetch");
  fetchSpy.mockResolvedValue(Response.json({ live: false }, { status: 503 }));

  await expect(fetchTraceSessions("example")).rejects.toThrow(/harness not running/i);
});

test("the Runs list and detail identify an Observatory API outage", async () => {
  using fetchSpy = spyOn(globalThis, "fetch");
  fetchSpy.mockResolvedValueOnce(devProxyOutage()).mockResolvedValueOnce(devProxyOutage());

  const results = await Promise.allSettled([fetchEngineRuns(), fetchEngineRun("archon", "example")]);
  const apiUnavailable: PromiseRejectedResult = {
    status: "rejected",
    reason: expect.objectContaining({ message: expect.stringMatching(/Observatory API/i) }),
  };
  expect(results).toEqual([apiUnavailable, apiUnavailable]);
});

test.each([
  ["registry list", () => fetchRegistryProjects()],
  ["project Start", () => launchRegistryProject("example")],
  ["project Stop", () => stopRegistryProject("example")],
  ["project Logs", () => fetchProjectLogs("example")],
] as const)("%s identifies an Observatory API outage", async (_operation, request) => {
  using fetchSpy = spyOn(globalThis, "fetch");
  fetchSpy.mockResolvedValueOnce(devProxyOutage());

  await expect(request()).rejects.toThrow(/Observatory API/i);
});
