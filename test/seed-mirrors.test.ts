import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// deploy/services-01/seed-mirrors.sh puts a repo's .mirror tarballs in place from the shared cache
// before the deploy installs. Each case runs it on a throwaway git repo, with gh signed out.
const script = join(import.meta.dir, "../deploy/services-01/seed-mirrors.sh");
const NAMES = ["effect-ui-0.0.0-9a74c82.tgz", "effect-ui-kit-0.0.0-9a74c82.tgz"];

let root = "";
let repo = "";
let cache = "";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const git = (...args: Array<string>) => Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });

function run() {
  const r = Bun.spawnSync(["bash", script, repo], {
    env: { ...process.env, EFFECT_UI_CACHE: cache, GH_CONFIG_DIR: join(root, "gh"), GH_TOKEN: "", GITHUB_TOKEN: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, stderr: r.stderr.toString() };
}

// A member that installs @effect/ui from .mirror, with a manifest of the given cache contents.
function member(withManifest: boolean, folder = ".") {
  const unit = join(repo, folder);
  mkdirSync(unit, { recursive: true });
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n.mirror/\n");
  writeFileSync(
    join(unit, "package.json"),
    JSON.stringify({ name: "fixture-member", dependencies: { "@effect/ui": `file:.mirror/${NAMES[0]}` } }),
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
  test("copies every listed tarball from the cache, the hashes check, and git stays clean", () => {
    member(true);
    fillCache();
    expect(run().code).toBe(0);
    for (const n of NAMES) expect(readFileSync(join(repo, ".mirror", n), "utf8")).toBe(`tarball ${n}`);
    expect(git("status", "--porcelain").stdout.toString()).toBe("");
  });

  test("a tarball missing from the cache fails when gh is not signed in", () => {
    member(true);
    fillCache();
    rmSync(join(cache, "9a74c82", NAMES[1]!));
    const r = run();
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("not in the cache");
  });

  test("a corrupt cache file fails the hash check", () => {
    member(true);
    fillCache();
    writeFileSync(join(cache, "9a74c82", NAMES[0]!), "corrupt");
    const r = run();
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("does not match its mirror.sha256");
  });

  test("a member that installs from .mirror without a mirror.sha256 fails", () => {
    member(false);
    fillCache();
    const r = run();
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("has no mirror.sha256");
  });

  test.each(["tracked", "untracked", "absent"])("a nested package with a %s manifest", (manifest) => {
    const folder = "sub";
    member(manifest !== "absent", folder);
    if (manifest === "untracked") {
      expect(git("rm", "--cached", `${folder}/mirror.sha256`).exitCode).toBe(0);
    }

    fillCache();
    const r = run();
    if (manifest === "tracked") {
      expect(r.code).toBe(0);
      // The folder is its own unit: its tarballs are seeded and checked like a repo root's.
      for (const n of NAMES) expect(readFileSync(join(repo, folder, ".mirror", n), "utf8")).toBe(`tarball ${n}`);
    } else {
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(
        `error: ${join(repo, folder, "package.json")} installs from .mirror, but ${repo} has no mirror.sha256 to check it`,
      );
    }
  });

  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "change");
  };
  const nestedError = (folder: string) =>
    `error: ${join(repo, folder, "package.json")} installs from .mirror, but ${repo} has no mirror.sha256 to check it`;

  test("a nested manifest that does not list the package's tarball fails", () => {
    member(true, "sub");
    writeFileSync(join(repo, "sub", "mirror.sha256"), `${sha256("other")}  .mirror/${NAMES[1]}\n`);
    commit();
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(nestedError("sub"));
  });

  test("a tracked folder named mirror.sha256 is not a manifest", () => {
    member(false, "sub");
    mkdirSync(join(repo, "sub", "mirror.sha256"));
    writeFileSync(join(repo, "sub", "mirror.sha256", "README"), "not a manifest\n");
    commit();
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(nestedError("sub"));
  });

  test("a tracked manifest missing from disk fails", () => {
    member(true, "sub");
    rmSync(join(repo, "sub", "mirror.sha256"));
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(nestedError("sub"));
  });

  test("a tracked dangling symlink is not a manifest", () => {
    member(false, "sub");
    symlinkSync("missing-target", join(repo, "sub", "mirror.sha256"));
    commit();
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(nestedError("sub"));
  });

  test("a nested unit whose tarball is missing from the cache fails", () => {
    member(true, "sub");
    fillCache();
    rmSync(join(cache, "9a74c82", NAMES[0]!));
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("not in the cache");
  });

  test("a nested unit with a corrupt cache file fails the hash check", () => {
    member(true, "sub");
    fillCache();
    writeFileSync(join(cache, "9a74c82", NAMES[0]!), "corrupt");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`a tarball in ${join(repo, "sub")} does not match its mirror.sha256`);
  });

  test("a nested manifest with only a comment line is not a manifest", () => {
    member(true, "sub");
    writeFileSync(join(repo, "sub", "mirror.sha256"), `# .mirror/${NAMES[0]}\n`);
    commit();
    fillCache();
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(nestedError("sub"));
  });

  test("a nested package that installs from ../.mirror is not a local unit", () => {
    member(true, "sub");
    writeFileSync(
      join(repo, "sub", "package.json"),
      JSON.stringify({ name: "fixture-member", dependencies: { "@effect/ui": `file:../.mirror/${NAMES[0]}` } }),
    );
    commit();
    fillCache();
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(nestedError("sub"));
  });

  test("a nested manifest may name its tarballs as ./.mirror/<name>", () => {
    member(true, "sub");
    writeFileSync(join(repo, "sub", "mirror.sha256"), NAMES.map((n) => `${sha256(`tarball ${n}`)}  ./.mirror/${n}\n`).join(""));
    commit();
    fillCache();
    expect(run().code).toBe(0);
  });

  // A nested unit with one dependency and one manifest line, written as given.
  function nestedUnit(dep: string, manifest: string) {
    mkdirSync(join(repo, "sub"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n.mirror/\n");
    writeFileSync(join(repo, "sub", "package.json"), JSON.stringify({ name: "fixture-member", dependencies: { "@effect/ui": dep } }));
    writeFileSync(join(repo, "sub", "mirror.sha256"), manifest);
    commit();
  }
  const plusName = "ui+-0.0.0-9a74c82.tgz";
  const line = (name: string, prefix = ".mirror/") => `${sha256(`tarball ${name}`)}  ${prefix}${name}`;

  test("a tarball name with + matches only its literal manifest line", () => {
    fillCache();
    writeFileSync(join(cache, "9a74c82", plusName), `tarball ${plusName}`);
    nestedUnit(`file:.mirror/${plusName}`, `${line(plusName)}\n`);
    expect(run().code).toBe(0);
  });

  test("a + name does not match a regex look-alike line", () => {
    fillCache();
    const lookAlike = "uii-0.0.0-9a74c82.tgz";
    writeFileSync(join(cache, "9a74c82", lookAlike), `tarball ${lookAlike}`);
    nestedUnit(`file:.mirror/${plusName}`, `${line(lookAlike)}\n`);
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(nestedError("sub"));
  });

  test("a dependency in a folder under .mirror is not a local tarball", () => {
    fillCache();
    nestedUnit(`file:.mirror/archive/.mirror/${NAMES[0]}`, `${line(NAMES[0]!)}\n`);
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(nestedError("sub"));
  });

  test("a nested manifest line outside its .mirror folder is rejected before any copy", () => {
    fillCache();
    nestedUnit(`file:.mirror/${NAMES[0]}`, `${line(NAMES[0]!)}\n${line(NAMES[1]!, "../shared/")}\n`);
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(nestedError("sub"));
    expect(Bun.file(join(repo, "shared", NAMES[1]!)).size).toBe(0);
  });

  test("a nested manifest without a final newline is rejected", () => {
    fillCache();
    nestedUnit(`file:.mirror/${NAMES[0]}`, line(NAMES[0]!));
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(nestedError("sub"));
  });

  test("a package path with a newline in a folder name is not a unit", () => {
    fillCache();
    const folder = "pkg\n";
    mkdirSync(join(repo, folder), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n.mirror/\n");
    writeFileSync(join(repo, folder, "package.json"), JSON.stringify({ name: "nl", dependencies: { "@effect/ui": `file:.mirror/${NAMES[0]}` } }));
    writeFileSync(join(repo, folder, "mirror.sha256"), `${line(NAMES[0]!)}\n`);
    // A decoy folder without the newline, whose manifest checks out, must not stand in for it.
    mkdirSync(join(repo, "pkg"), { recursive: true });
    writeFileSync(join(repo, "pkg", "mirror.sha256"), `${line(NAMES[0]!)}\n`);
    commit();
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("installs from .mirror, but");
  });

  test("a single-quoted .mirror spec next to a listed one is not a unit", () => {
    fillCache();
    mkdirSync(join(repo, "sub"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n.mirror/\n");
    writeFileSync(
      join(repo, "sub", "package.json"),
      `{"name":"sq","dependencies":{"@effect/ui":"file:.mirror/${NAMES[0]}","other":'file:.mirror/other.tgz'}}`,
    );
    writeFileSync(join(repo, "sub", "mirror.sha256"), `${line(NAMES[0]!)}\n`);
    commit();
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(nestedError("sub"));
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
    expect(run().code).toBe(0);
  });

  test("a member that does not use .mirror needs nothing", () => {
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "plain-member" }));
    expect(run().code).toBe(0);
  });
});
