import { expect, jest, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

// Linked viewer packages must share the renderer's React instance, as in Vite.
const build = await Bun.build({
  entrypoints: [Bun.resolveSync("../src/ui/pages/TracesPage", import.meta.dir)],
  target: "bun",
  external: ["react", "react-dom"],
});
if (!build.success) throw new AggregateError(build.logs, "TracesPage test bundle failed");
const source = await build.outputs[0].text();
const { TracesPage } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

const firstProject = { id: "first", name: "First project", live: true, tracesAvailable: true };
const firstTrace = {
  id: "trace-1",
  label: "First trace",
  status: "completed",
  piSessionCount: 0,
  eventCount: 0,
};
const newTrace = { ...firstTrace, id: "trace-2", label: "New trace" };

function afterDelay(ms, signal, response) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve(response);
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function withTraces(delay, scenario, listResponse = () => Response.json({ trace_sessions: [firstTrace] })) {
  const window = new Window();
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  jest.useFakeTimers();
  window.setInterval = globalThis.setInterval;
  window.clearInterval = globalThis.clearInterval;
  const view = document.body.appendChild(document.createElement("div"));
  const root = createRoot(view);
  const listReads = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async (url, { signal }) => {
    if (url === "/registry/kernels/first/kernel/trace-sessions/trace-1") {
      return Response.json({ session: firstTrace, events: [], pi_sessions: [], agent_runs: [] });
    }
    if (!/^\/registry\/kernels\/(first|second)\/kernel\/trace-sessions$/.test(url)) {
      throw new Error(`Unexpected request ${url}`);
    }
    listReads.push({ url, signal });
    return afterDelay(delay, signal, listResponse(listReads.length, signal));
  });

  try {
    await scenario({
      view,
      listReads,
      advance: (ms) => act(async () => jest.advanceTimersByTime(ms)),
      render: (project = firstProject) => act(async () => root.render(<TracesPage project={project} />)),
    });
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
}

test.each([29_000, 31_000])("shows the first trace after a %i ms list read", async (delay) => {
  await withTraces(delay, async ({ view, listReads, advance, render }) => {
    await render();
    expect(view.textContent).toContain("Loading");
    await advance(Math.min(delay, 30_000));
    if (delay > 30_000) await advance(delay - 30_000);

    expect({
      screen: view.textContent,
      firstReadAborted: listReads[0].signal.aborted,
    }).toEqual({
      screen: expect.stringContaining("First trace"),
      firstReadAborted: false,
    });
  });
});

test.each([
  ["the project changes", { ...firstProject, id: "second", name: "Second project" }],
  ["the trace database disappears", { ...firstProject, tracesAvailable: false }],
])("cancels a pending list read when %s", async (_, nextProject) => {
  await withTraces(31_000, async ({ view, listReads, advance, render }) => {
    await render();
    await advance(10_000);
    const pending = listReads[0];
    await render(nextProject);
    expect(pending.signal.aborted).toBe(true);
    await advance(21_000);
    expect(view.textContent).not.toContain("First trace");
  }, (read) => Response.json({ trace_sessions: read === 1 ? [firstTrace] : [] }));
});

test("keeps the selected trace open through a failed refresh and the next successful refresh", async () => {
  await withTraces(29_000, async ({ view, advance, render }) => {
    await render();
    await advance(29_000);
    const row = [...view.querySelectorAll("button")].find((button) => button.textContent.includes("First trace"));
    await act(async () => row.click());
    expect(view.querySelector('button[aria-label="All traces"]')).not.toBeNull();

    await advance(1_000);
    expect(view.textContent).not.toContain("Loading");
    await advance(29_000);
    expect(view.textContent).toContain("Fixture list unavailable");
    expect(view.querySelector('button[aria-label="All traces"]')).not.toBeNull();

    await advance(1_000);
    await advance(29_000);
    expect(view.textContent).not.toContain("Fixture list unavailable");
    const back = view.querySelector('button[aria-label="All traces"]');
    expect(back).not.toBeNull();
    await act(async () => back.click());
    expect(view.textContent).toContain("New trace");
  }, (read) => {
    if (read === 2) return Response.json({ error: "Fixture list unavailable" }, { status: 500 });
    return Response.json({ trace_sessions: read === 1 ? [firstTrace] : [newTrace, firstTrace] });
  });
});

test.each(["headers", "body"])("recovers when the first list read stalls at the %s", async (stage) => {
  await withTraces(1, async ({ view, advance, render }) => {
    await render();
    await advance(1);
    for (let tick = 0; tick < 7; tick++) await advance(30_000);
    expect(view.textContent).toContain("First trace");
  }, (read, signal) => {
    if (read > 1) return Response.json({ trace_sessions: [firstTrace] });
    const stalled = () => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return stage === "headers" ? stalled() : { ok: true, json: stalled };
  });
});
