import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { checkPlaceIds, type PlaceTestElement } from "@codecaine-ai/design-system/place";
import { Effect } from "effect";

import type { ActionRecord } from "../api";
import { ActionsPageMessage, ActionsPageNoDeps, ReadActions } from "./ActionsPage";

const record = (id: number, threadId: string | null, target: string): ActionRecord => ({
  id,
  runId: "run-a",
  threadId,
  agent: "claude",
  tool: "docs_write_text",
  target,
  result: "ok",
  snapshotId: null,
  at: "2026-11-30T09:00:00.000Z",
});
const argsOf = (s: { readonly current: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> } }) =>
  s.current.pending.map((pending) => pending.command.args);

describe("ActionsPage", () => {
  it.effect("names each action row to a screen capture by its record id", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ActionsPageNoDeps, {});
      s.resolve(ReadActions, ActionsPageMessage.SucceededReadActions({ read: 1, path: "/fixture/log.sqlite", records: [record(42, "t2", "pages/b"), record(7, null, "pages/a")] }));
      assert.deepStrictEqual(
        s.all(Locator.tag("tr")).map((row) => row.attrs?.id),
        [undefined, "action:42", "action:7"],
      );
      assert.deepStrictEqual(checkPlaceIds(s.root as PlaceTestElement), []);
    }),
  );

  it.effect("reads the log, filters by a typed thread and by a row's target, and clears", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ActionsPageNoDeps, {});
      assert.deepStrictEqual(argsOf(s), [{ read: 1, filter: { thread: "", target: "" } }]);
      s.expect(Locator.text("Reading the action log…"))
        .toExist()
        .resolve(ReadActions, ActionsPageMessage.SucceededReadActions({ read: 1, path: "/fixture/log.sqlite", records: [record(2, "t2", "pages/b"), record(1, null, "pages/a")] }))
        .expect(Locator.text("2 actions · /fixture/log.sqlite"))
        .toExist()
        .fire(HtmlLocator.label("Thread id"), "input", { value: "  t2 " })
        .fire(Locator.tag("form"), "submit");
      assert.deepStrictEqual(argsOf(s), [{ read: 2, filter: { thread: "t2", target: "" } }]);
      s.resolve(ReadActions, ActionsPageMessage.SucceededReadActions({ read: 2, path: "/fixture/log.sqlite", records: [record(2, "t2", "pages/b")] }))
        .click(HtmlLocator.role("button", { name: "pages/b" }));
      assert.deepStrictEqual(argsOf(s), [{ read: 3, filter: { thread: "t2", target: "pages/b" } }]);
      s.resolve(ReadActions, ActionsPageMessage.SucceededReadActions({ read: 3, path: "/fixture/log.sqlite", records: [] }))
        .expect(Locator.text("No actions match. Source: /fixture/log.sqlite"))
        .toExist()
        .click("Clear");
      assert.deepStrictEqual(argsOf(s), [{ read: 4, filter: { thread: "", target: "" } }]);
      s.resolve(ReadActions, ActionsPageMessage.FailedReadActions({ read: 4, message: "Observatory API unavailable." }))
        .expect(Locator.text("Observatory API unavailable."))
        .toExist();
    }),
  );
});
