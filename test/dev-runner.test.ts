import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("the dev UI targets the API port selected by OBSERVATORY_API_PORT", () => {
  const home = mkdtempSync(join(tmpdir(), "observatory-dev-"));
  try {
    // The runner stops both children when either exits. Rendezvous after both captures.
    execFileSync("mkfifo", [join(home, "ready")]);
    writeFileSync(join(home, "bun"), `#!/bin/sh
set -eu
case "$*" in
  "run api")
    printf '%s\\n' "$OBSERVATORY_API_PORT" "$PORT" > "$HOME/api-ports"
    read -r ready < "$HOME/ready"
    ;;
  "run ui")
    printf '%s' "$API_TARGET" > "$HOME/ui-target"
    echo ready > "$HOME/ready"
    ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });

    const result = spawnSync(process.execPath, [resolve(import.meta.dir, "../scripts/dev.ts")], {
      cwd: home,
      env: { HOME: home, PATH: home, OBSERVATORY_API_PORT: "18830" },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);

    const [override, port] = readFileSync(join(home, "api-ports"), "utf8").split("\n");
    const apiPort = override || port;
    expect(apiPort).toBe("18830");
    expect(readFileSync(join(home, "ui-target"), "utf8")).toBe(`http://127.0.0.1:${apiPort}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
