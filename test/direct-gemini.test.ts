import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readGeminiSnapshot, type Snapshot } from "../src/server/direct-gemini";

let directory: string;
let path: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "observatory-gemini-"));
  path = join(directory, "snapshot.json");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const empty = (status: Snapshot["status"]): Snapshot => ({ label: "Gemini", status, checkedAt: null, windows: [] });
const unavailable = empty("unavailable");
const short: Snapshot["windows"][number] = { id: "gemini-5h", durationMinutes: 300, remainingPercent: 0, resetsAt: 200 };
const weekly: typeof short = { id: "gemini-weekly", durationMinutes: 10080, remainingPercent: 99.5, resetsAt: 300 };
const ready: Snapshot = { label: "Gemini", status: "ready", checkedAt: 100, windows: [short, weekly] };
const expired = (window: typeof short) => ({ ...window, remainingPercent: null, resetsAt: null });

test("expires each window at its reset, preserving the observation even after both expire", async () => {
  writeFileSync(path, JSON.stringify(ready));
  expect(await readGeminiSnapshot(path, 100)).toEqual(ready);
  expect(await readGeminiSnapshot(path, 200)).toEqual({ ...ready, windows: [expired(short), weekly] });
  expect(await readGeminiSnapshot(path, 300)).toEqual({ ...ready, windows: [expired(short), expired(weekly)] });
  writeFileSync(path, JSON.stringify({ ...ready, windows: [expired(short)] }));
  expect(await readGeminiSnapshot(path, 300)).toEqual({ ...ready, windows: [expired(short)] });
});

test("only the literal off setting hides Gemini", async () => {
  const hidden = { label: "Gemini", status: "hidden", checkedAt: null, windows: [] } as const;
  expect(await readGeminiSnapshot("off", 100)).toEqual(hidden);
  expect(await readGeminiSnapshot("OFF", 100)).toEqual(unavailable);
  expect(await readGeminiSnapshot("off ", 100)).toEqual(unavailable);
  writeFileSync(path, JSON.stringify(hidden));
  expect(await readGeminiSnapshot(path, 100)).toEqual(unavailable);
});

test("returns only the public non-ready states", async () => {
  for (const status of ["signed-out", "usage-disabled", "unsupported", "unavailable",
    "unverified", "identity-mismatch", "ambiguous"] as const) {
    writeFileSync(path, JSON.stringify(empty(status)));
    expect(await readGeminiSnapshot(path, 200)).toEqual(empty(status));
  }
});

test("rejects the entire document for private fields, inconsistent states or invalid windows", async () => {
  for (const value of [
    null, { ...unavailable, status: "other" }, empty("ready"), { ...ready, status: "signed-out" },
    { ...ready, label: "other" }, { ...ready, email: "private@example.test" },
    { ...ready, checkedAt: 201 }, { ...ready, checkedAt: 1.5 }, { ...ready, checkedAt: 0 },
    { ...ready, windows: [short, short] },
    ...[{ source: "private" }, { id: "other" }, { durationMinutes: 300 }, { resetsAt: 100 },
      { resetsAt: null }, { resetsAt: 9e15 }, { remainingPercent: -1 }, { remainingPercent: 101 },
      { remainingPercent: "10" }].map(change => ({ ...ready, windows: [short, { ...weekly, ...change }] })),
  ]) {
    writeFileSync(path, JSON.stringify(value));
    expect(await readGeminiSnapshot(path, 200)).toEqual(unavailable);
  }
});

test("accepts exactly 8192 bytes and rejects larger or malformed files", async () => {
  const text = JSON.stringify(ready);
  writeFileSync(path, text.padEnd(8192));
  expect(await readGeminiSnapshot(path, 100)).toEqual(ready);
  for (const content of [text.padEnd(8193), "", "{broken"]) {
    writeFileSync(path, content);
    expect(await readGeminiSnapshot(path, 100)).toEqual(unavailable);
  }
});

test("distinguishes missing config and files from invalid paths, directories and symlinks", async () => {
  expect(await readGeminiSnapshot(undefined, 100)).toEqual(empty("signed-out"));
  expect(await readGeminiSnapshot(path, 100)).toEqual(empty("signed-out"));
  expect(await readGeminiSnapshot("relative.json", 100)).toEqual(unavailable);
  expect(await readGeminiSnapshot(directory, 100)).toEqual(unavailable);
  const link = join(directory, "link");
  symlinkSync(path, link);
  expect(await readGeminiSnapshot(link, 100)).toEqual(unavailable);
  writeFileSync(path, JSON.stringify(ready));
  expect(await readGeminiSnapshot(link, 100)).toEqual(unavailable);
  if (process.getuid?.() !== 0) {
    chmodSync(path, 0);
    expect(await readGeminiSnapshot(path, 100)).toEqual(unavailable);
  }
});
