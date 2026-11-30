import { expect, spyOn, test } from "bun:test";

import { fetchActions, fetchTraceSessions } from "../src/ui/api";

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
