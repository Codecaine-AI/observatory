import { defineConfig } from "vitest/config";

// The UI suite: the model, Scene and markup tests beside each module of src/ui (happy-dom), and the
// browser checks (*.browser.test.ts), which drive Chromium one file at a time. `bun test` runs test/.
export default defineConfig({
  test: {
    // Bun runs vitest on dev-01, which has no Node. Bun cannot start vitest's fork workers.
    pool: "threads",
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["src/ui/**/*.test.ts"],
          exclude: ["src/ui/**/*.browser.test.ts"],
          environment: "happy-dom",
          testTimeout: 15_000,
        },
      },
      {
        extends: true,
        test: {
          name: "browser",
          include: ["src/ui/**/*.browser.test.ts"],
          environment: "node",
          fileParallelism: false,
          testTimeout: 120_000,
        },
      },
    ],
  },
});
