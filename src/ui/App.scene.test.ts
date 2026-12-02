import { SidebarShell, SidebarShellEvents } from "@codecaine-ai/agent-kernel-viewer-shell/effect";
import { Locator } from "@effect/ui/testing";
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Component } from "@effect/ui";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";

import { AppMessage, AppNoDeps, PushAddress, ReadMode, ReplaceRunsAddress, StoreTheme } from "./App";
import { LocalApp, RunsPage } from "./lazy";
import { LocalAppEvents } from "./LocalApp";
import { RunsPageEvents } from "./pages/RunsPage";

const props = (initialRoute: Record<string, unknown> = { page: "work" }) => ({ initialRoute: initialRoute as never, initialTheme: "dark" as const });
const argsOf = (s: { readonly current: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> } }) =>
  s.current.pending.map((pending) => pending.command.args);
const RUN = { engine: "archon", runId: "348ba65d-4a9a" };

describe("App", () => {
  it.effect("renders no shell until the mode is known, then the server shell", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AppNoDeps, props());
      assert.deepStrictEqual(argsOf(s), [{ theme: "dark" }, { attempt: 0 }]);
      s.resolve(StoreTheme, Component.noop)
        .expect(Locator.attr("aria-busy", "true"))
        .toExist()
        .resolve(ReadMode, AppMessage.SucceededReadMode({ attempt: 0, mode: "server" }))
        .expect(Locator.attr("aria-busy", "true"))
        .toBeAbsent()
        .expect(Locator.attr("data-theme-toggle"))
        .toHaveAttribute("aria-label", "Switch to the light theme");
      assert.deepStrictEqual(argsOf(s), []);
    }),
  );

  it.effect("reads the mode again 3 s after a failed read, or at once on Retry, and drops the older read's answer", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AppNoDeps, props());
      s.resolve(StoreTheme, Component.noop)
        .resolve(ReadMode, AppMessage.FailedReadMode({ attempt: 0 }))
        .expect(HtmlLocator.role("alert"))
        .toHaveText("The Observatory API did not answer. Trying again.");
      assert.deepStrictEqual(s.current.subscriptions(), ["history", "mode-retry-0"]);
      s.subscription("mode-retry-0", AppMessage.TickedModeRetry({ attempt: 0 }));
      assert.deepStrictEqual(argsOf(s), [{ attempt: 1 }]);
      assert.deepStrictEqual(s.current.subscriptions(), ["history"]);
      // Retry starts the next read at once: the wait of the read before it ends.
      s.resolve(ReadMode, AppMessage.FailedReadMode({ attempt: 1 })).click("Retry");
      assert.deepStrictEqual(argsOf(s), [{ attempt: 2 }]);
      // No wait while a read is in flight.
      assert.deepStrictEqual(s.current.subscriptions(), ["history"]);
      s.resolve(ReadMode, AppMessage.SucceededReadMode({ attempt: 2, mode: "local" }));
      assert.deepStrictEqual(s.current.subscriptions(), ["history"]);
    }),
  );

  it.effect("in server mode, writes /workflows in place of /runs, and follows the shell's links", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AppNoDeps, props({ page: "runs", run: null }));
      s.resolve(StoreTheme, Component.noop).resolve(ReadMode, AppMessage.SucceededReadMode({ attempt: 0, mode: "server" }));
      assert.deepStrictEqual(argsOf(s), [{}]);
      s.resolve(ReplaceRunsAddress, Component.noop).childEmit(SidebarShell, SidebarShellEvents.RequestedOpenRun({ run: RUN }));
      assert.deepStrictEqual(argsOf(s), [{ route: { page: "runs", run: RUN } }]);
      // The run page names itself in the shell's heading.
      s.resolve(PushAddress, Component.noop).childEmit(RunsPage, RunsPageEvents.NamedPage({ runKey: "archon/348ba65d-4a9a", title: "budget-nightly" }));
      s.childEmit(RunsPage, RunsPageEvents.RequestedRun({ run: null }));
      assert.deepStrictEqual(argsOf(s), [{ route: { page: "workflows" } }]);
      s.resolve(PushAddress, Component.noop);
    }),
  );

  it.effect("in local mode, switches the theme and follows the local shell's links", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AppNoDeps, props({ page: "actions" }));
      s.resolve(StoreTheme, Component.noop)
        .resolve(ReadMode, AppMessage.SucceededReadMode({ attempt: 0, mode: "local" }))
        .childEmit(LocalApp, LocalAppEvents.ClickedTheme());
      assert.deepStrictEqual(argsOf(s), [{ theme: "light" }]);
      s.resolve(StoreTheme, Component.noop).childEmit(LocalApp, LocalAppEvents.RequestedRoute({ route: { page: "runs", run: null } }));
      // Local mode keeps the run list address.
      assert.deepStrictEqual(argsOf(s), [{ route: { page: "runs", run: null } }]);
      s.resolve(PushAddress, Component.noop);
    }),
  );
});
