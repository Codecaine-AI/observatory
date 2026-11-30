import { expect, test } from "bun:test";
import { resolve } from "node:path";

import { environmentReads } from "../scripts/untangle/environment-reads";
test("every environment read has a capture isolation rule", () => {
  const script = resolve(import.meta.dir, "../scripts/untangle/preflight.py");
  const result = Bun.spawnSync(["python3", script, "--check"]);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});

test("the capture inventory distinguishes environment reads from ordinary strings", () => {
  const source = [
    'const { NEW_SETTING: alias } = process.env;',
    'const target = Bun.env[`ANOTHER_SETTING`];',
    'const mode = process["env"].MODE;',
    'const port = readEnv("TEST_PORT");',
    'const response = new Response("OK");',
  ].join("\n");
  expect([...environmentReads(source, "fixture.ts")].sort()).toEqual([
    "ANOTHER_SETTING", "MODE", "NEW_SETTING", "TEST_PORT",
  ]);
});
