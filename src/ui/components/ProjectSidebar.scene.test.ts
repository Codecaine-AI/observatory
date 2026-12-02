import { HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";

import { ProjectLogsDisclosureNoDeps, ReadProjectLogs } from "./ProjectSidebar";

const argsOf = (s: { readonly current: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> } }) =>
  s.current.pending.map((pending) => pending.command.args);

describe("ProjectLogsDisclosure", () => {
  it.effect("reads the logs the first time it opens, and shows them on later opens", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProjectLogsDisclosureNoDeps, { projectId: "crashed-harness", exitCode: 1 });
      s.expect(Locator.tag("summary")).toHaveText("Logs · exit 1").fire(Locator.tag("details"), "toggle", { open: true });
      assert.deepStrictEqual(argsOf(s), [{ projectId: "crashed-harness" }]);
      s.expect(Locator.text("Loading…"))
        .toExist()
        .resolve(ReadProjectLogs, { _tag: "SucceededReadLogs", lines: ["fixture: exited with code 1"] })
        .expect(Locator.tag("pre"))
        .toHaveText("fixture: exited with code 1")
        .fire(Locator.tag("details"), "toggle", { open: false })
        .fire(Locator.tag("details"), "toggle", { open: true });
      assert.deepStrictEqual(argsOf(s), []);
    }),
  );

  it.effect("shows a failed read", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProjectLogsDisclosureNoDeps, { projectId: "crashed-harness" });
      s.expect(Locator.tag("summary"))
        .toHaveText("Logs")
        .fire(Locator.tag("details"), "toggle", { open: true })
        .resolve(ReadProjectLogs, { _tag: "FailedReadLogs", message: "Observatory API unavailable." })
        .expect(Locator.text("Observatory API unavailable."))
        .toExist();
    }),
  );
});
