/**
 * The browser checks' harness: the Vite page in browser/ on a free port in
 * 4847-4849, and Chromium from the machine's Playwright cache. `withFixture`
 * opens one fixture, fails on any page error, and stops everything it started.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { expect } from "@effect/vitest";
import { chromium, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";

const BROWSER_DIR = join(import.meta.dirname, "..", "..", "..", "browser");
const CHROMIUM = join(homedir(), ".cache/ms-playwright/chromium-1248/chrome-linux64/chrome");

const devServer = async (): Promise<ViteDevServer> => {
  const start = async (port: number) => {
    const server = await createServer({ configFile: join(BROWSER_DIR, "vite.config.ts"), logLevel: "error", server: { port, strictPort: true } });
    return server.listen().catch((error: unknown) => server.close().then(() => Promise.reject(error)));
  };
  for (let port = 4847; port < 4849; port++) {
    try {
      return await start(port);
    } catch {
      continue;
    }
  }
  return start(4849);
};

/**
 * Opens `fixture` (a path under src/ui/, such as "mounts.browser.fixture.ts")
 * and runs `run` on the page. A page error or console error fails the check.
 */
export async function withFixture(fixture: string, run: (page: Page) => Promise<void>): Promise<void> {
  const server = await devServer();
  const browser = await chromium.launch({ executablePath: CHROMIUM });
  const errors: Array<string> = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    const base = server.resolvedUrls?.local[0]?.replace(/\/$/, "") ?? "";
    await page.goto(`${base}/?fixture=${encodeURIComponent(fixture)}`);
    await page.waitForFunction(() => document.body.dataset["fixtureReady"] !== undefined || document.body.dataset["fixtureError"] !== undefined);
    const missing = await page.evaluate(() => document.body.dataset["fixtureError"]);
    expect(missing, "the fixture exists").toBeUndefined();
    await run(page);
    expect(errors, "page errors").toEqual([]);
  } finally {
    await browser.close();
    await server.close();
  }
}
