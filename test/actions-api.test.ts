import { expect, spyOn, test } from "bun:test";

import { fetchActions, fetchEngineRun, fetchEngineRuns, fetchTraceSessions } from "../src/ui/api";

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
  const outageResponse = () =>
    new Response('{"live":false}\n', {
      status: 503,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  fetchSpy.mockResolvedValueOnce(outageResponse()).mockResolvedValueOnce(outageResponse());

  const results = await Promise.allSettled([fetchEngineRuns(), fetchEngineRun("archon", "example")]);
  const apiUnavailable: PromiseRejectedResult = {
    status: "rejected",
    reason: expect.objectContaining({ message: expect.stringMatching(/Observatory API/i) }),
  };
  expect(results).toEqual([apiUnavailable, apiUnavailable]);
});
