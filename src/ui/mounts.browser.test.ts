// @vitest-environment node
import { describe, expect, it } from "@effect/vitest";

import { withFixture } from "./testing/browser";

describe("WriteTabTitle", () => {
  it("writes the tab title on mount and on each change, and stops when its element goes", async () => {
    await withFixture("mounts.browser.fixture.ts", async (page) => {
      await page.waitForFunction(() => document.title === "Action log · Observatory");
      await page.getByRole("button", { name: "Rename" }).click();
      await page.waitForFunction(() => document.title === "Engine runs · Observatory");
      await page.getByRole("button", { name: "Remove" }).click();
      await page.getByRole("heading").waitFor({ state: "detached" });
      expect(await page.title()).toBe("Engine runs · Observatory");
    });
  });
});
