import { expect, jest, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

// Linked viewer packages must share the renderer's React instance, as in Vite.
const build = await Bun.build({
  entrypoints: [Bun.resolveSync("../src/ui/App", import.meta.dir)],
  target: "bun",
  external: ["react", "react-dom"],
});
if (!build.success) throw new AggregateError(build.logs, "App test bundle failed");
const source = await build.outputs[0].text();
const { App } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

test("retries startup when a 502 health response body stays open", async () => {
  const window = new Window();
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  jest.useFakeTimers();
  window.setInterval = globalThis.setInterval;
  window.clearInterval = globalThis.clearInterval;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let healthReads = 0;
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async (url, { signal } = {}) => {
    switch (url) {
      case "/api/health": {
        healthReads += 1;
        if (healthReads > 1) return Response.json({ mode: "local" });
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("Bad Gateway"));
            signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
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

    await act(async () => jest.advanceTimersByTime(3_000));

    expect(healthReads).toBe(2);
    expect(document.body.textContent).toContain("No actions match. Source: test-action-log");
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
