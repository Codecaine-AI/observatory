import { KernelTraceWorkspace, KernelTraceWorkspaceEvents } from "@codecaine-ai/agent-kernel-viewer-shell/effect";
import { HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { assert, describe, it, vi } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import type { EngineRunSummary } from "../domain";
import { childProps } from "../testing/child";
import { ReadRun, ReadRunList, RunsPage, RunsPageEvents, RunsPageMessage, loadRun, loadRunList } from "./RunsPage";

const summary = (runId: string, workflowName: string): EngineRunSummary => ({
  engine: "archon",
  runId,
  workflowName,
  status: "succeeded",
  startedAt: null,
  endedAt: null,
});
const FIRST = { engine: "archon", runId: "first" };
const SECOND = { engine: "archon", runId: "second" };
type WorkspaceProps = { readonly rows: ReadonlyArray<{ readonly title: string }>; readonly detail: { readonly title: string } | null; readonly loading?: boolean };
const workspace = (s: { readonly current: { readonly view: () => unknown } }) => childProps<WorkspaceProps>(s.current.view() as never, KernelTraceWorkspace)!;
const titles = (s: { readonly current: { readonly view: () => unknown } }) => workspace(s).rows.map((row) => row.title);
const detailTitle = (s: { readonly current: { readonly view: () => unknown } }) => workspace(s).detail?.title ?? null;
const argsOf = (s: { readonly current: { readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }> } }) =>
  s.current.pending.map((pending) => [pending.command.name, pending.command.args]);

describe("RunsPage", () => {
  it.effect("reads the list on its poll, skips a tick while a read is in flight, and keeps the list through a failed refresh", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RunsPage, { run: null });
      assert.deepStrictEqual(s.current.subscriptions(), ["list"]);
      s.subscription("list", RunsPageMessage.TickedList());
      assert.deepStrictEqual(argsOf(s), [["ReadRunList", {}]]);
      assert.strictEqual(workspace(s).loading, true);
      // A tick while the list read is in flight starts no second read.
      s.keepPending(ReadRunList).subscription("list", RunsPageMessage.TickedList());
      assert.deepStrictEqual(argsOf(s), [["ReadRunList", {}]]);
      s.resolve(ReadRunList, RunsPageMessage.SucceededReadList({ runs: [summary("first", "Cached workflow")] }));
      assert.deepStrictEqual(titles(s), ["Cached workflow"]);
      s.subscription("list", RunsPageMessage.TickedList())
        .resolve(ReadRunList, RunsPageMessage.FailedReadList({ message: "Fixture list unavailable" }))
        .expect(Locator.text("Fixture list unavailable"))
        .toExist();
      assert.deepStrictEqual(titles(s), ["Cached workflow"]);
      s.subscription("list", RunsPageMessage.TickedList())
        .resolve(ReadRunList, RunsPageMessage.SucceededReadList({ runs: [summary("first", "Refreshed workflow")] }))
        .expect(Locator.text("Fixture list unavailable"))
        .toBeAbsent();
      assert.deepStrictEqual(titles(s), ["Refreshed workflow"]);
    }),
  );

  it.effect("shows a slow run, refreshes it quietly, keeps it through a failed refresh, and names the page", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RunsPage, { run: FIRST });
      assert.deepStrictEqual(s.current.subscriptions(), ["list", "run-archon/first"]);
      s.subscription("list", RunsPageMessage.TickedList())
        .resolve(ReadRunList, RunsPageMessage.SucceededReadList({ runs: [summary("first", "First workflow")] }))
        .subscription("run-archon/first", RunsPageMessage.TickedRun({ runKey: "archon/first", run: FIRST }))
        .emitted(RunsPageEvents.NamedPage({ runKey: "archon/first", title: null }));
      assert.deepStrictEqual(argsOf(s), [["ReadRun", { runKey: "archon/first", run: FIRST }]]);
      s.resolve(ReadRun, RunsPageMessage.SucceededReadRun({ runKey: "archon/first", run: summary("first", "Detail response 1"), spans: [] }))
        .emitted(RunsPageEvents.NamedPage({ runKey: "archon/first", title: "Detail response 1" }));
      assert.strictEqual(detailTitle(s), "Detail response 1");
      // A quiet refresh keeps the run on screen while it reads, and after it fails.
      s.subscription("run-archon/first", RunsPageMessage.TickedRun({ runKey: "archon/first", run: FIRST }));
      assert.strictEqual(detailTitle(s), "Detail response 1");
      assert.strictEqual(workspace(s).loading, false);
      s.resolve(ReadRun, RunsPageMessage.FailedReadRun({ runKey: "archon/first", message: "Engine run read timed out." }))
        .expect(Locator.text("Engine run read timed out."))
        .toBeAbsent();
      assert.strictEqual(detailTitle(s), "Detail response 1");
      s.subscription("run-archon/first", RunsPageMessage.TickedRun({ runKey: "archon/first", run: FIRST }))
        .resolve(ReadRun, RunsPageMessage.SucceededReadRun({ runKey: "archon/first", run: summary("first", "Detail response 2"), spans: [] }))
        .emitted(RunsPageEvents.NamedPage({ runKey: "archon/first", title: "Detail response 2" }));
      assert.strictEqual(detailTitle(s), "Detail response 2");
    }),
  );

  it.effect("stops reading the list once the run shows in server mode, and reads it again while the run's reads fail", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RunsPage, { run: FIRST, sessionLinks: true });
      s.keepPending("runSession");
      const poll = RunsPageMessage.TickedRun({ runKey: "archon/first", run: FIRST });
      const answer = RunsPageMessage.SucceededReadRun({ runKey: "archon/first", run: summary("first", "First"), spans: [] });
      // The list shows until the run does.
      assert.deepStrictEqual(s.current.subscriptions(), ["list", "run-archon/first"]);
      s.subscription("run-archon/first", poll)
        .emitted(RunsPageEvents.NamedPage({ runKey: "archon/first", title: null }))
        .resolve(ReadRun, answer)
        .emitted(RunsPageEvents.NamedPage({ runKey: "archon/first", title: "First" }));
      assert.deepStrictEqual(s.current.subscriptions(), ["run-archon/first"]);

      // An outage still reaches the reader of an open run, through the list's error.
      s.subscription("run-archon/first", poll).resolve(ReadRun, RunsPageMessage.FailedReadRun({ runKey: "archon/first", message: "Fixture outage" }));
      assert.deepStrictEqual(s.current.subscriptions(), ["list", "run-archon/first"]);
      s.subscription("list", RunsPageMessage.TickedList())
        .resolve(ReadRunList, RunsPageMessage.FailedReadList({ message: "Fixture list unavailable" }))
        .expect(Locator.text("Fixture list unavailable"))
        .toExist();
      assert.strictEqual(detailTitle(s), "First");

      s.subscription("run-archon/first", poll).resolve(ReadRun, answer).expect(Locator.text("Fixture list unavailable")).toBeAbsent();
      assert.deepStrictEqual(s.current.subscriptions(), ["run-archon/first"]);

      // Another run shows the list again until it is in.
      s.props({ run: SECOND, sessionLinks: true }).keepPending("runSession");
      assert.deepStrictEqual(s.current.subscriptions(), ["list", "run-archon/second"]);
    }),
  );

  it.effect("starts over on another run, whose read cuts the read of the run before", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RunsPage, { run: FIRST });
      s.subscription("list", RunsPageMessage.TickedList())
        .resolve(ReadRunList, RunsPageMessage.SucceededReadList({ runs: [summary("first", "First"), summary("second", "Second")] }))
        .subscription("run-archon/first", RunsPageMessage.TickedRun({ runKey: "archon/first", run: FIRST }))
        .emitted(RunsPageEvents.NamedPage({ runKey: "archon/first", title: null }))
        .keepPending(ReadRun)
        .props({ run: SECOND });
      assert.deepStrictEqual(s.current.subscriptions(), ["list", "run-archon/second"]);
      s.subscription("run-archon/second", RunsPageMessage.TickedRun({ runKey: "archon/second", run: SECOND }))
        .emitted(RunsPageEvents.NamedPage({ runKey: "archon/second", title: null }))
;
      // The read of the second run cut the read of the first (`switch`): only it is in flight.
      assert.deepStrictEqual(argsOf(s), [["ReadRun", { runKey: "archon/second", run: SECOND }]]);
      assert.strictEqual(detailTitle(s), null);
      s.resolve(ReadRun, RunsPageMessage.SucceededReadRun({ runKey: "archon/second", run: summary("second", "Detail for second"), spans: [] }))
        .emitted(RunsPageEvents.NamedPage({ runKey: "archon/second", title: "Detail for second" }));
      assert.strictEqual(detailTitle(s), "Detail for second");
    }),
  );

  it.effect("opens a run from the list and goes back to all runs", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RunsPage, { run: null });
      s.subscription("list", RunsPageMessage.TickedList())
        .resolve(ReadRunList, RunsPageMessage.SucceededReadList({ runs: [summary("first", "First")] }))
        .childEmit(KernelTraceWorkspace, KernelTraceWorkspaceEvents.Selected({ rowId: "archon/first" }))
        .emitted(RunsPageEvents.RequestedRun({ run: FIRST }))
        .childEmit(KernelTraceWorkspace, KernelTraceWorkspaceEvents.RequestedBack())
        .emitted(RunsPageEvents.RequestedRun({ run: null }));
    }),
  );

  it.effect("keeps the read of a loading run when its row is clicked again", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RunsPage, { run: FIRST });
      s.subscription("list", RunsPageMessage.TickedList())
        .resolve(ReadRunList, RunsPageMessage.SucceededReadList({ runs: [summary("first", "First")] }))
        .subscription("run-archon/first", RunsPageMessage.TickedRun({ runKey: "archon/first", run: FIRST }))
        .emitted(RunsPageEvents.NamedPage({ runKey: "archon/first", title: null }))
        .keepPending(ReadRun)
        .childEmit(KernelTraceWorkspace, KernelTraceWorkspaceEvents.Selected({ rowId: "archon/first" }))
        .emitted(RunsPageEvents.RequestedRun({ run: FIRST }));
      assert.deepStrictEqual(argsOf(s), [["ReadRun", { runKey: "archon/first", run: FIRST }]]);
      s.resolve(ReadRun, RunsPageMessage.SucceededReadRun({ runKey: "archon/first", run: summary("first", "First"), spans: [] }))
        .emitted(RunsPageEvents.NamedPage({ runKey: "archon/first", title: "First" }));
      assert.strictEqual(detailTitle(s), "First");
    }),
  );

  it.effect("refreshes a run again when it is reopened after Back cut its refresh", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RunsPage, { run: FIRST });
      const poll = RunsPageMessage.TickedRun({ runKey: "archon/first", run: FIRST });
      s.subscription("run-archon/first", poll)
        .emitted(RunsPageEvents.NamedPage({ runKey: "archon/first", title: null }))
        .resolve(ReadRun, RunsPageMessage.SucceededReadRun({ runKey: "archon/first", run: summary("first", "Old"), spans: [] }))
        .emitted(RunsPageEvents.NamedPage({ runKey: "archon/first", title: "Old" }))
        .subscription("run-archon/first", poll)
        .childEmit(KernelTraceWorkspace, KernelTraceWorkspaceEvents.RequestedBack())
        .emitted(RunsPageEvents.RequestedRun({ run: null }));
      assert.deepStrictEqual(argsOf(s), []);
      s.props({ run: null }).props({ run: FIRST }).subscription("run-archon/first", poll);
      assert.deepStrictEqual(argsOf(s), [["ReadRun", { runKey: "archon/first", run: FIRST }]]);
      s.resolve(ReadRun, RunsPageMessage.SucceededReadRun({ runKey: "archon/first", run: summary("first", "New"), spans: [] }))
        .emitted(RunsPageEvents.NamedPage({ runKey: "archon/first", title: "New" }));
      assert.strictEqual(detailTitle(s), "New");
    }),
  );
});

describe("the run reads", () => {
  it.effect("give up a stalled list read at its 150 s deadline, which aborts the request", () =>
    Effect.gen(function* () {
      const signals: Array<AbortSignal> = [];
      using fetchSpy = vi.spyOn(globalThis, "fetch");
      fetchSpy.mockImplementation((_url, init) => {
        const signal = init?.signal;
        if (signal) signals.push(signal);
        return new Promise(() => {});
      });
      const fiber = yield* Effect.forkChild(loadRunList);
      yield* TestClock.adjust("149999 millis");
      assert.strictEqual(signals[0]?.aborted, false);
      yield* TestClock.adjust("1 millis");
      assert.deepStrictEqual(yield* Fiber.join(fiber), RunsPageMessage.FailedReadList({ message: "Engine run list read timed out." }));
      assert.strictEqual(signals[0]?.aborted, true);
    }),
  );

  it.effect("give up a run read that stalls at the body at its deadline", () =>
    Effect.gen(function* () {
      using fetchSpy = vi.spyOn(globalThis, "fetch");
      fetchSpy.mockImplementation(
        async (_url, init) =>
          new Response(
            new ReadableStream({
              start(controller) {
                init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
              },
            }),
            { headers: { "content-type": "application/json" } },
          ),
      );
      const fiber = yield* Effect.forkChild(loadRun("archon/first", FIRST));
      yield* TestClock.adjust("150 seconds");
      assert.deepStrictEqual(yield* Fiber.join(fiber), RunsPageMessage.FailedReadRun({ runKey: "archon/first", message: "Engine run read timed out." }));
    }),
  );
});
