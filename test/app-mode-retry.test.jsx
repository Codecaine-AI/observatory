import { expect, jest, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { fetchObservatoryMode } from "../src/ui/api";

// Linked viewer packages must share the renderer's React instance, as in Vite.
const build = await Bun.build({
  entrypoints: [Bun.resolveSync("../src/ui/App", import.meta.dir)],
  target: "bun",
  external: ["react", "react-dom"],
});
if (!build.success) throw new AggregateError(build.logs, "App test bundle failed");
const source = await build.outputs[0].text();
const { App } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

test.each([
  ["retries startup when a 502 health response body stays open", true],
  ["can retry a complete 502 immediately", false],
])("%s", async (_name, staysOpen) => {
  const window = new Window();
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  jest.useFakeTimers();
  window.setInterval = globalThis.setInterval;
  window.clearInterval = globalThis.clearInterval;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let healthReads = 0;
  let bodyCancelled = false;
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async (url, { signal } = {}) => {
    switch (url) {
      case "/api/health": {
        healthReads += 1;
        if (healthReads > 1) return Response.json({ mode: "local" });
        if (!staysOpen) return new Response("Bad Gateway", { status: 502 });
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("Bad Gateway"));
            signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
          },
          cancel() {
            bodyCancelled = true;
            return new Promise(() => {});
          },
        });
        return new Response(body, { status: 502 });
      }
      case "/registry/projects":
        return Response.json({ projects: [] });
      case "/api/actions":
        return Response.json({ path: "test-action-log", records: [] });
      default:
        throw new Error(`Unexpected request ${url}`);
    }
  });
  try {
    await act(async () => root.render(<App />));
    expect(healthReads).toBe(1);

    if (staysOpen) {
      await act(async () => jest.advanceTimersByTime(3_000));
    } else {
      expect(document.querySelector("[role=alert]")?.textContent).toContain("Trying again");
      await act(async () => document.querySelector("button").click());
    }

    expect(healthReads).toBe(2);
    expect(document.body.textContent).toContain("No actions match. Source: test-action-log");
    if (staysOpen) expect(bodyCancelled).toBe(true);
  } finally {
    try {
      await act(async () => root.unmount());
    } finally {
      fetch.mockRestore();
      jest.useRealTimers();
      for (const key of Object.keys(globals)) {
        if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
        else delete globalThis[key];
      }
      await window.happyDOM.close();
    }
  }
});

test.each([
  [{ mode: "server" }, "server"],
  [{ status: "ok" }, "local"],
])("reads the mode from a successful health response %j", async (payload, mode) => {
  using fetch = spyOn(globalThis, "fetch");
  fetch.mockResolvedValue(Response.json(payload));

  await expect(fetchObservatoryMode()).resolves.toBe(mode);
});

test("a successful health response with invalid JSON still fails the mode read", async () => {
  using fetch = spyOn(globalThis, "fetch");
  fetch.mockResolvedValue(new Response("not JSON"));

  await expect(fetchObservatoryMode()).rejects.toBeInstanceOf(SyntaxError);
});
