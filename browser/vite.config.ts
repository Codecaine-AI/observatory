import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
/** Codecaine Core: the linked viewer packages, prompt-kit and the design system resolve into it. */
const CORE_DIR = realpathSync(resolve(REPO_ROOT, ".."));

// The browser-check page. src/ui/testing/browser.ts starts it on a free port in 4847-4849.
export default defineConfig({
  root: HERE,
  appType: "spa",
  resolve: { dedupe: ["@effect/ui", "effect"] },
  optimizeDeps: { exclude: ["@codecaine-ai/prompt-kit", "@codecaine-ai/agent-kernel-viewer-ui", "@codecaine-ai/agent-kernel-viewer-shell", "@codecaine-ai/agent-kernel-viewer-core"] },
  server: { host: "127.0.0.1", strictPort: true, fs: { allow: [REPO_ROOT, CORE_DIR] } },
});
