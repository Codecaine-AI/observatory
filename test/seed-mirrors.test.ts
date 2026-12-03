import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// deploy/services-01/seed-mirrors.sh puts a repo's .mirror tarballs in place from the shared cache
// before the deploy installs. Each case runs it on a throwaway git repo.
const script = join(import.meta.dir, "../deploy/services-01/seed-mirrors.sh");
const NAMES = ["effect-ui-0.0.0-9a74c82.tgz", "effect-ui-kit-0.0.0-9a74c82.tgz"];

let root = "";
let repo = "";
let cache = "";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const git = (...args: Array<string>) => Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });

function run(path = Bun.env.PATH) {
  const r = Bun.spawnSync(["bash", script, repo], {
    env: {
      ...Bun.env,
      PATH: path,
      EFFECT_UI_CACHE: cache,
      GH_CONFIG_DIR: join(root, "gh"),
      GH_TOKEN: "",
      GITHUB_TOKEN: "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, stderr: r.stderr.toString() };
}

// A member that installs @effect/ui from .mirror, with a manifest of the given cache contents.
function member(withManifest: boolean, folder: string, mirrorScript?: string) {
  const unit = join(repo, folder);
  mkdirSync(unit, { recursive: true });
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n.mirror/\n");
  writeFileSync(
    join(unit, "package.json"),
    JSON.stringify({
      name: "mirror",
      dependencies: { "@effect/ui": `file:.mirror/${NAMES[0]}` },
      scripts: mirrorScript ? { mirror: mirrorScript } : {},
    }),
  );
  if (withManifest) {
    writeFileSync(join(unit, "mirror.sha256"), NAMES.map((n) => `${sha256(`tarball ${n}`)}  .mirror/${n}\n`).join(""));
  }
  git("add", "-A");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
}

function fillCache() {
  mkdirSync(join(cache, "9a74c82"), { recursive: true });
  for (const n of NAMES) writeFileSync(join(cache, "9a74c82", n), `tarball ${n}`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seed-mirrors-"));
  repo = join(root, "member");
  cache = join(root, "cache");
  mkdirSync(repo);
  mkdirSync(join(root, "gh"));
  git("init", "-q");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("seed-mirrors.sh", () => {
  test.each([".", "sub"])("seeds and verifies the mirror in %s, leaving git clean", (folder) => {
    member(true, folder);
    fillCache();
    expect(run().code).toBe(0);
    for (const n of NAMES) expect(readFileSync(join(repo, folder, ".mirror", n), "utf8")).toBe(`tarball ${n}`);
    expect(git("status", "--porcelain").stdout.toString()).toBe("");
  });

  test("a tarball missing from the cache fails when gh is not signed in", () => {
    member(true, ".");
    fillCache();
    rmSync(join(cache, "9a74c82", NAMES[1]!));
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("not in the cache");
  });

  test.each([".", "sub"])("rejects a corrupt cache file for %s", (folder) => {
    member(true, folder);
    fillCache();
    writeFileSync(join(cache, "9a74c82", NAMES[0]!), "corrupt");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("does not match its mirror.sha256");
  });

  test.each([".", "sub"])("rejects a package in %s without a manifest", (folder) => {
    member(false, folder);
    fillCache();
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      `error: ${join(repo, folder, "package.json")} installs from .mirror, but ${repo} has no mirror.sha256 to check it`,
    );
  });

  test.each(["without", "with"])("nested cache miss %s a mirror script when gh is signed in", (setting) => {
    const hasScript = setting === "with";
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    member(true, "sub", hasScript ? "mkdir -p .mirror && cp ../../fallback/* .mirror/" : undefined);
    const fallback = join(root, "fallback");
    mkdirSync(fallback);
    for (const n of NAMES) writeFileSync(join(fallback, n), `tarball ${n}`);

    const r = run(`${bin}:${Bun.env.PATH}`);
    if (hasScript) {
      expect(r.code).toBe(0);
      for (const n of NAMES) {
        expect(readFileSync(join(repo, "sub", ".mirror", n), "utf8")).toBe(`tarball ${n}`);
      }
    } else {
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`${join(repo, "sub")} needs a mirror script`);
    }
  });

  test("a core root passes when only a nested member repo installs from .mirror", () => {
    // The deploy slot: the core root is a repo, and each member is a nested repo inside it.
    writeFileSync(join(repo, ".gitignore"), "member-a/\n");
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "core-root", workspaces: ["member-a"] }));
    git("add", "-A");
    git("-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "root");
    const nested = join(repo, "member-a");
    mkdirSync(nested);
    Bun.spawnSync(["git", "-C", nested, "init", "-q"]);
    writeFileSync(join(nested, "package.json"), JSON.stringify({ dependencies: { "@effect/ui": `file:.mirror/${NAMES[0]}` } }));
    expect(Bun.spawnSync(["git", "-C", nested, "add", "package.json"]).exitCode).toBe(0);
    expect(run().code).toBe(0);
  });

  test("a member that does not use .mirror needs nothing", () => {
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "plain-member" }));
    expect(run().code).toBe(0);
  });
});
