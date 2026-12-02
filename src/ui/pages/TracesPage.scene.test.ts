import type { KernelTraceSessionDetail, KernelTraceSessionSummary } from "@codecaine-ai/agent-kernel-viewer-core";
import { KernelTraceWorkspace, KernelTraceWorkspaceEvents } from "@codecaine-ai/agent-kernel-viewer-shell/effect";
import { HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { assert, describe, it, vi } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import type { RegistryProject } from "../api";
import { childProps } from "../testing/child";
import { ReadTraceDetail, ReadTraceSessions, TracesPageMessage, TracesPageNoDeps, loadTraceSessions } from "./TracesPage";

const AT = "2026-07-27T16:10:21.976Z";
const trace = (id: string, topic: string): KernelTraceSessionSummary => ({
  id,
  containerId: id,
  kind: "session",
  label: id,
  topic,
  status: "done",
  phase: null,
  createdAt: AT,
  updatedAt: AT,
  piSessionCount: 0,
  eventCount: 0,
  latestEventAt: AT,
  metadata: {},
});
const detailOf = (summary: KernelTraceSessionSummary): KernelTraceSessionDetail =>
  ({
    session: { id: summary.id, containerId: summary.id, kind: "session", label: summary.label, topic: summary.topic, status: summary.status, createdAt: AT, updatedAt: AT },
    container: null,
    pi_sessions: [],
    agent_runs: [],
    events: [],
  }) as unknown as KernelTraceSessionDetail;
const project = (tracesAvailable = true): RegistryProject => ({
  id: "first",
  name: "First kernel",
  live: true,
  writable: false,
  tracesAvailable,
  extensionPackage: null,
  launchable: false,
  managed: { state: "idle" },
});

type WorkspaceProps = {
  readonly rows: ReadonlyArray<{ readonly title: string }>;
  readonly selectedRowId: string | null;
  readonly detail: { readonly title: string } | null;
  readonly loading?: boolean;
};
const workspace = (s: { readonly current: { readonly view: () => unknown } }) => childProps<WorkspaceProps>(s.current.view() as never, KernelTraceWorkspace)!;
const titles = (s: { readonly current: { readonly view: () => unknown } }) => workspace(s).rows.map((row) => row.title);
const argsOf = (s: { readonly current: { readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }> } }) =>
  s.current.pending.map((pending) => [pending.command.name, pending.command.args]);

const DEMO = trace("demo", "State demo run");
const EMPTY = trace("empty", "Empty fixture run");

describe("TracesPage", () => {
  it.effect("shows the list at rest after the first read, and opens a trace only when the reader picks one", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TracesPageNoDeps, { project: project() });
      assert.deepStrictEqual(s.current.subscriptions(), ["list-true"]);
      s.subscription("list-true", TracesPageMessage.TickedList({ listKey: "list-true" }));
      assert.deepStrictEqual(argsOf(s), [["observatory/ReadTraceSessions", { projectId: "first", listRead: 1 }]]);
      assert.strictEqual(workspace(s).loading, true);
      s.resolve(ReadTraceSessions, TracesPageMessage.SucceededReadList({ listRead: 1, sessions: [DEMO, EMPTY] }));
      assert.deepStrictEqual(titles(s), ["State demo run", "Empty fixture run"]);
      assert.strictEqual(workspace(s).selectedRowId, null);
      assert.deepStrictEqual(argsOf(s), []);
      s.childEmit(KernelTraceWorkspace, "first", KernelTraceWorkspaceEvents.Selected({ rowId: "demo" }));
      assert.deepStrictEqual(argsOf(s), [["observatory/ReadTraceDetail", { projectId: "first", sessionId: "demo" }]]);
      s.resolve(ReadTraceDetail, TracesPageMessage.SucceededReadDetail({ sessionId: "demo", detail: detailOf(DEMO) }));
      assert.strictEqual(workspace(s).detail?.title, "State demo run");
    }),
  );

  it.effect("keeps the open trace through a failed refresh and the next successful one", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TracesPageNoDeps, { project: project() });
      s.subscription("list-true", TracesPageMessage.TickedList({ listKey: "list-true" }))
        .resolve(ReadTraceSessions, TracesPageMessage.SucceededReadList({ listRead: 1, sessions: [DEMO] }))
        .childEmit(KernelTraceWorkspace, "first", KernelTraceWorkspaceEvents.Selected({ rowId: "demo" }))
        .resolve(ReadTraceDetail, TracesPageMessage.SucceededReadDetail({ sessionId: "demo", detail: detailOf(DEMO) }))
        // A refresh is quiet: it reads with the list and the trace on screen.
        .subscription("list-true", TracesPageMessage.TickedList({ listKey: "list-true" }));
      assert.strictEqual(workspace(s).loading, false);
      s.resolve(ReadTraceSessions, TracesPageMessage.FailedReadList({ listRead: 2, message: "Trace sessions unavailable." }))
        .expect(Locator.text("Trace sessions unavailable."))
        .toExist();
      assert.deepStrictEqual(titles(s), ["State demo run"]);
      assert.strictEqual(workspace(s).detail?.title, "State demo run");
      s.subscription("list-true", TracesPageMessage.TickedList({ listKey: "list-true" }))
        .resolve(ReadTraceSessions, TracesPageMessage.SucceededReadList({ listRead: 3, sessions: [DEMO, EMPTY] }))
        .expect(Locator.text("Trace sessions unavailable."))
        .toBeAbsent();
      assert.strictEqual(workspace(s).selectedRowId, "demo");
      assert.strictEqual(workspace(s).detail?.title, "State demo run");
    }),
  );

  it.effect("waits for a slow list read across ticks, and reads at once when the trace database appears", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TracesPageNoDeps, { project: project(false) });
      s.subscription("list-false", TracesPageMessage.TickedList({ listKey: "list-false" }))
        .expect(Locator.text("No traces yet. The project has not created its trace database."))
        .toExist()
        // A tick while the read is in flight starts no second read.
        .keepPending(ReadTraceSessions)
        .subscription("list-false", TracesPageMessage.TickedList({ listKey: "list-false" }));
      assert.deepStrictEqual(argsOf(s), [["observatory/ReadTraceSessions", { projectId: "first", listRead: 1 }]]);
      // The database appeared: a new poll reads at once, and the answer of the read before is dropped.
      s.props({ project: project(true) });
      assert.deepStrictEqual(s.current.subscriptions(), ["list-true"]);
      s.subscription("list-true", TracesPageMessage.TickedList({ listKey: "list-true" }));
      assert.deepStrictEqual(argsOf(s), [
        ["observatory/ReadTraceSessions", { projectId: "first", listRead: 1 }],
        ["observatory/ReadTraceSessions", { projectId: "first", listRead: 2 }],
      ]);
      s.resolve(ReadTraceSessions, TracesPageMessage.SucceededReadList({ listRead: 1, sessions: [EMPTY] }));
      assert.deepStrictEqual(titles(s), []);
      s.resolve(ReadTraceSessions, TracesPageMessage.SucceededReadList({ listRead: 2, sessions: [DEMO] }));
      assert.deepStrictEqual(titles(s), ["State demo run"]);
    }),
  );
});

describe("the trace list read", () => {
  it.effect("gives up a read that stalls at the headers at its 150 s deadline, which aborts the request", () =>
    Effect.gen(function* () {
      const signals: Array<AbortSignal> = [];
      using fetchSpy = vi.spyOn(globalThis, "fetch");
      fetchSpy.mockImplementation((_url, init) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise(() => {});
      });
      const fiber = yield* Effect.forkChild(loadTraceSessions("first", 1));
      yield* TestClock.adjust("149 seconds");
      assert.strictEqual(signals[0]?.aborted, false);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* Fiber.join(fiber), TracesPageMessage.FailedReadList({ listRead: 1, message: "Trace session list timed out." }));
      assert.strictEqual(signals[0]?.aborted, true);
    }),
  );
});
