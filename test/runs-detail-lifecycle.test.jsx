import { expect, test, jest, spyOn } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { RunsPage } from "../src/ui/pages/RunsPage";

for (const latency of [29_000, 31_000]) {
  test(`shows the open run after a ${latency} ms detail read with periodic refresh`, async () => {
    const window = new Window();
    const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
    const previous = Object.getOwnPropertyDescriptors(globalThis);
    Object.assign(globalThis, globals);
    jest.useFakeTimers();
    window.setInterval = globalThis.setInterval;
    window.clearInterval = globalThis.clearInterval;
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    const run = { engine: "archon", runId: "fixture", workflowName: "Fixture detail title", status: "succeeded", startedAt: null };
    const start = Date.now();
    const trace = [];
    const record = (event) => trace.push([Date.now() - start, event]);
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async (url, { signal }) => {
      if (url === "/api/engine-runs") return Response.json({ engine_runs: [] });
      if (url !== "/api/engine-runs/archon/fixture") throw new Error(`Unexpected request ${url}`);
      record("detail started");
      return new Promise((resolve, reject) => {
        const abort = () => {
          record("detail aborted");
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", abort);
          record("detail completed");
          resolve(Response.json({ run, spans: [] }));
        }, latency);
        signal.addEventListener("abort", abort, { once: true });
      });
    });
    try {
      await act(async () => root.render(<RunsPage run={run} onOpen={() => {}} />));
      for (const time of [29_000, 30_000, 31_000, 59_000, 60_000, 61_000]) {
        await act(async () => jest.advanceTimersByTime(start + time - Date.now()));
      }
      expect({ trace, screen: document.body.textContent }).toMatchObject({
        screen: expect.stringContaining(run.workflowName),
      });
    } finally {
      await act(async () => root.unmount());
      fetch.mockRestore();
      jest.useRealTimers();
      for (const key of Object.keys(globals)) {
        if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
        else delete globalThis[key];
      }
      await window.happyDOM.close();
    }
  });
}
