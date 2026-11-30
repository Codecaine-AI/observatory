import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("every environment read has a capture isolation rule", () => {
  const script = resolve(import.meta.dir, "../scripts/untangle/preflight.py");
  const result = Bun.spawnSync(["python3", script, "--check"]);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
