import { expect, test, jest, spyOn } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
// Linked viewer packages must share the renderer's React instance, as in Vite.
const build = await Bun.build({
  entrypoints: [Bun.resolveSync("../src/ui/pages/RunsPage", import.meta.dir)],
  target: "bun",
  external: ["react", "react-dom"],
});
if (!build.success) throw new AggregateError(build.logs, "RunsPage test bundle failed");
const source = await build.outputs[0].text();
const { RunsPage } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

test("shows slow run details, refreshes quietly and cancels reads when leaving a run", async () => {
  const window = new Window();
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  jest.useFakeTimers();
  window.setInterval = globalThis.setInterval;
  window.clearInterval = globalThis.clearInterval;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const requests = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async (url, { signal }) => {
    if (url === "/api/engine-runs") return Response.json({ engine_runs: [] });
    const runId = url.match(/^\/api\/engine-runs\/archon\/(first|second)$/)?.[1];
    if (!runId) throw new Error(`Unexpected request ${url}`);
    requests.push({ runId, signal });
    const workflowName = `Detail response ${requests.length}`;
    return new Promise((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        const run = { engine: "archon", runId, workflowName, status: "succeeded", startedAt: null };
        resolve(Response.json({ run, spans: [] }));
      }, 31_000);
      signal.addEventListener("abort", abort, { once: true });
    });
  });
  const advance = (ms) => act(async () => jest.advanceTimersByTime(ms));
  const select = (runId) => act(async () => {
    root.render(<RunsPage run={{ engine: "archon", runId }} onOpen={() => {}} />);
  });
  try {
    await select("first");
    await advance(30_000);
    await advance(1_000);
    expect(document.body.textContent).toContain("Detail response 1");
    await advance(29_000);
    expect(document.body.textContent).toContain("Detail response 1");
    await advance(31_000);
    expect(document.body.textContent).toContain("Detail response 2");

    await advance(29_000);
    const previousRead = requests.at(-1);
    await select("second");
    expect(previousRead.signal.aborted).toBe(true);
    expect(document.body.textContent).not.toContain("Detail response 2");
    expect(requests.at(-1).runId).toBe("second");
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
  expect(requests.at(-1).signal.aborted).toBe(true);
});
