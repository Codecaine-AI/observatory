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

async function withRunsPage(readDetail, check, readList = () => runList()) {
  const window = new Window();
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  jest.useFakeTimers();
  window.setInterval = globalThis.setInterval;
  window.clearInterval = globalThis.clearInterval;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async (url, { signal }) => {
    if (url === "/api/engine-runs") return readList(signal);
    const runId = url.match(/^\/api\/engine-runs\/archon\/(first|second)$/)?.[1];
    if (!runId) throw new Error(`Unexpected request ${url}`);
    return readDetail(runId, signal);
  });
  const advance = (ms) => act(async () => jest.advanceTimersByTime(ms));
  const select = (runId) => act(async () => {
    root.render(<RunsPage run={runId ? { engine: "archon", runId } : null} onOpen={() => {}} />);
  });
  try {
    await check({ select, advance });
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

function runSummary(runId, workflowName) {
  return { engine: "archon", runId, workflowName, status: "succeeded", startedAt: null };
}

function runDetail(runId, workflowName) {
  return Response.json({ run: runSummary(runId, workflowName), spans: [] });
}

function runList(...runs) {
  return Response.json({ engine_runs: runs });
}

function delayedResponse(ms, signal, response) {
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

test("shows slow run details, refreshes quietly and cancels reads when leaving a run", async () => {
  const requests = [];
  await withRunsPage((runId, signal) => {
    requests.push({ runId, signal });
    const workflowName = `Detail response ${requests.length}`;
    return delayedResponse(31_000, signal, runDetail(runId, workflowName));
  }, async ({ select, advance }) => {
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
  });
  expect(requests.at(-1).signal.aborted).toBe(true);
});

test.each([29_000, 61_000])("shows a run after a %i ms list read", async (delay) => {
  const reads = [];
  await withRunsPage(() => { throw new Error("Unexpected run detail read"); }, async ({ select, advance }) => {
    await select(null);
    expect(document.body.textContent).toContain("Loading");
    for (let elapsed = 0; elapsed < delay; elapsed += 30_000) {
      await advance(Math.min(30_000, delay - elapsed));
    }
    expect(document.body.textContent).toContain("Completed background workflow");
    expect(reads[0].aborted).toBe(false);
  }, (signal) => {
    reads.push(signal);
    return delayedResponse(delay, signal, runList(runSummary("first", "Completed background workflow")));
  });
});

test("keeps the last list and the selected run through a failed refresh", async () => {
  let reads = 0;
  await withRunsPage(
    (runId) => runDetail(runId, "Selected workflow"),
    async ({ select, advance }) => {
      await select(null);
      expect(document.body.textContent).toContain("Cached workflow");
      await select("first");
      await advance(30_000);
      expect(document.body.textContent).toContain("Selected workflow");
      expect(document.body.textContent).toContain("Fixture list unavailable");
      await select(null);
      expect(document.body.textContent).toContain("Cached workflow");
      await advance(30_000);
      expect(document.body.textContent).toContain("Refreshed workflow");
      expect(document.body.textContent).not.toContain("Fixture list unavailable");
    },
    () => {
      reads += 1;
      if (reads === 2) return Response.json({ error: "Fixture list unavailable" }, { status: 503 });
      return runList(runSummary("first", reads === 1 ? "Cached workflow" : "Refreshed workflow"));
    },
  );
});

test("applies the list deadline independently of run selection and retries", async () => {
  const reads = [];
  await withRunsPage(
    (runId) => runDetail(runId, `Detail for ${runId}`),
    async ({ select, advance }) => {
      await select("first");
      await advance(10_000);
      await select("second");
      expect(reads[0].aborted).toBe(false);
      expect(document.body.textContent).toContain("Detail for second");

      for (let tick = 0; tick < 4; tick++) await advance(30_000);
      await advance(19_999);
      expect(reads[0].aborted).toBe(false);
      expect(document.body.textContent).toContain("Detail for second");
      await advance(1);
      expect(reads[0].aborted).toBe(true);
      expect(document.body.textContent).toContain("Engine run list read timed out.");
      expect(document.body.textContent).toContain("Detail for second");

      await advance(30_000);
      await select(null);
      expect(document.body.textContent).toContain("Recovered workflow");
      expect(document.body.textContent).not.toContain("Engine run list read timed out.");
    },
    (signal) => {
      reads.push(signal);
      if (reads.length > 1) return runList(runSummary("first", "Recovered workflow"));
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  );
});

test.each(["headers", "body"])("refreshes the open run after a read stalls at the %s", async (stall) => {
  let reads = 0;
  await withRunsPage((runId, signal) => {
    reads += 1;
    if (reads === 1) return runDetail(runId, "Initial workflow");
    if (reads > 2) return runDetail(runId, "Updated workflow");
    if (stall === "headers") {
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return new Response(new ReadableStream({
      start(controller) {
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    }), { headers: { "content-type": "application/json" } });
  }, async ({ select, advance }) => {
    await select("first");
    expect(document.body.textContent).toContain("Initial workflow");
    await advance(30_000);
    expect(document.body.textContent).toContain("Initial workflow");
    for (let tick = 0; tick < 7; tick++) await advance(30_000);
    expect(document.body.textContent).toContain("Updated workflow");
  });
});
