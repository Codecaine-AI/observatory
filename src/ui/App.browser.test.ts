// @vitest-environment node
import { describe, expect, it } from "@effect/vitest";

import { withFixture } from "./testing/browser";

type Check = {
  readonly observatoryCheck: {
    unmount(): Promise<void>;
    counts(): { readonly listeners: Record<string, number>; readonly timers: number; readonly nodes: number };
  };
};

describe("App", () => {
  it("mounts the server shell, follows a link and Back, and leaves no listener, timer or node after unmount", async () => {
    await withFixture("App.browser.fixture.ts", async (page) => {
      await page.getByRole("link", { name: "Tree Reader Initial Setup" }).waitFor();
      expect(await page.getByRole("heading", { level: 1 }).textContent()).toBe("Work");

      await page.getByRole("link", { name: "Workflows" }).click();
      await page.waitForURL("**/workflows");
      expect(await page.getByRole("heading", { level: 1 }).textContent()).toBe("Workflows");
      await page.goBack();
      await page.waitForURL("**/work");
      await page.getByRole("link", { name: "Tree Reader Initial Setup" }).waitFor();

      await page.getByRole("button", { name: "Switch to the light theme" }).click();
      expect(await page.evaluate(() => document.documentElement.dataset["theme"])).toBe("light");

      // While mounted, the app listens for Back and Forward and the shell for its shortcut.
      const live = await page.evaluate(() => (window as unknown as Check).observatoryCheck.counts());
      expect(live.listeners["window:popstate"]).toBeGreaterThan(0);
      expect(live.nodes).toBeGreaterThan(0);

      await page.evaluate(() => (window as unknown as Check).observatoryCheck.unmount());
      expect(await page.evaluate(() => (window as unknown as Check).observatoryCheck.counts())).toEqual({ listeners: {}, timers: 0, nodes: 0 });
    });
  });
});
