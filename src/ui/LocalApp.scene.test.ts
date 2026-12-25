import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { checkPlaceIds, type PlaceTestElement } from "@codecaine-ai/design-system/place";
import { Effect } from "effect";

import type { RegistryProject } from "./api";
import { LocalAppEvents, LocalAppMessage, LocalAppNoDeps, ReadProjects, RunProjectAction } from "./LocalApp";
import { WriteTabTitle } from "./mounts";

const project = (id: string, name: string, overrides: Partial<RegistryProject> = {}): RegistryProject => ({
  id,
  name,
  live: false,
  writable: false,
  tracesAvailable: true,
  extensionPackage: null,
  launchable: true,
  managed: { state: "idle" },
  ...overrides,
});
const IDLE = project("idle-kernel", "Idle kernel");
const argsOf = (s: { readonly current: { readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }> } }) =>
  s.current.pending.map((pending) => [pending.command.name, pending.command.args]);

describe("LocalApp", () => {
  it.effect("reads the registry, names the tab, and reports an empty registry only after a read", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LocalAppNoDeps, { route: { page: "actions" }, theme: "dark" });
      s.expectMount(WriteTabTitle({ title: "Action log · Observatory" })).expect(Locator.text("Checking")).toExist();
      assert.deepStrictEqual(argsOf(s), [["observatory/ReadProjects", {}]]);
      s.resolve(ReadProjects, LocalAppMessage.SucceededReadProjects({ projects: [] }))
        .expect(Locator.text("No projects registered. Add one to registry.json, then refresh."))
        .toExist();
      assert.deepStrictEqual(s.current.subscriptions(), ["registry"]);
    }),
  );

  it.effect("starts a project, polls each second while it starts, and shows a failed stop", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LocalAppNoDeps, { route: { page: "actions" }, theme: "dark" });
      s.expectMount(WriteTabTitle({ title: "Action log · Observatory" }))
        .resolve(ReadProjects, LocalAppMessage.SucceededReadProjects({ projects: [IDLE] }))
        .click(HtmlLocator.role("button", { name: "Start" }))
        .expect(Locator.text("Starting…"))
        .toExist();
      assert.deepStrictEqual(argsOf(s), [["observatory/RunProjectAction", { projectId: "idle-kernel", kind: "start" }]]);
      assert.deepStrictEqual(s.current.subscriptions(), ["registry", "starting"]);
      s.resolve(RunProjectAction, LocalAppMessage.SucceededProjectAction({ projectId: "idle-kernel", managed: { state: "running", pid: 42 } }));
      // A started project reads the registry again; its supervisor owns it now, so it offers Stop.
      assert.deepStrictEqual(argsOf(s), [["observatory/ReadProjects", {}]]);
      s.resolve(ReadProjects, LocalAppMessage.SucceededReadProjects({ projects: [{ ...IDLE, live: true, managed: { state: "running", pid: 42 } }] }))
        .click(HtmlLocator.role("button", { name: "Stop" }))
        .resolve(RunProjectAction, LocalAppMessage.FailedProjectAction({ projectId: "idle-kernel", kind: "stop", message: "Observatory API unavailable." }))
        .expect(Locator.text("Observatory API unavailable."))
        .toExist()
        .resolve(ReadProjects, LocalAppMessage.FailedReadProjects({ message: "Observatory API unavailable." }));
    }),
  );

  it.effect("hides the kill command of a run after a failed registry read, until a read succeeds", () =>
    Effect.gen(function* () {
      const run = { ...IDLE, live: true, managed: { state: "running" as const, pid: 4242, leadsGroup: true as const } };
      const command = Locator.attr("data-kill-group");
      const s = yield* HtmlScene.make(LocalAppNoDeps, { route: { page: "actions" }, theme: "dark" });
      s.expectMount(WriteTabTitle({ title: "Action log · Observatory" }))
        .resolve(ReadProjects, LocalAppMessage.SucceededReadProjects({ projects: [run] }))
        .expect(command)
        .toExist()
        .click(HtmlLocator.role("button", { name: "Refresh" }))
        .resolve(ReadProjects, LocalAppMessage.FailedReadProjects({ message: "Observatory API unavailable." }))
        .expect(command)
        .toBeAbsent()
        // The run stays on the page, with its Stop button.
        .expect(HtmlLocator.role("button", { name: "Stop" }))
        .toExist()
        // The next read clears the error text at once, but not the doubt about the pid.
        .click(HtmlLocator.role("button", { name: "Refresh" }))
        .expect(command)
        .toBeAbsent()
        .resolve(ReadProjects, LocalAppMessage.SucceededReadProjects({ projects: [run] }))
        .expect(command)
        .toExist();
    }),
  );

  it.effect("names each project row in the sidebar to a screen capture by its registry id", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LocalAppNoDeps, { route: { page: "actions" }, theme: "dark" });
      s.expectMount(WriteTabTitle({ title: "Action log · Observatory" })).resolve(ReadProjects, LocalAppMessage.SucceededReadProjects({ projects: [IDLE, project("prj_0042", "Crashed harness", { managed: { state: "failed", exitCode: 1 } })] }));
      assert.deepStrictEqual(
        s.all(Locator.tag("li")).map((row) => [row.attrs?.id, Locator.textOf(row).includes("Traces")]),
        [
          ["project:idle-kernel", true],
          ["project:prj_0042", true],
        ],
      );
      assert.deepStrictEqual(checkPlaceIds(s.root as PlaceTestElement), []);
    }),
  );

  it.effect("asks for the page of a link, and switches the theme", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LocalAppNoDeps, { route: { page: "actions" }, theme: "dark" });
      s.expectMount(WriteTabTitle({ title: "Action log · Observatory" }))
        .resolve(ReadProjects, LocalAppMessage.SucceededReadProjects({ projects: [IDLE] }))
        .click(HtmlLocator.role("link", { name: "Runs" }))
        .expectDefaultPrevented()
        .emitted(LocalAppEvents.RequestedRoute({ route: { page: "runs", run: null } }))
        .click(Locator.inside(HtmlLocator.role("navigation", { name: "Pages" }), HtmlLocator.role("link", { name: "Traces" })))
        .emitted(LocalAppEvents.RequestedRoute({ route: { page: "traces", projectId: "idle-kernel" } }))
        .click(HtmlLocator.role("button", { name: "Light" }))
        .emitted(LocalAppEvents.ClickedTheme());
    }),
  );
});
