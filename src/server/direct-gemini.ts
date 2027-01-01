import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Config, Effect, Option, Schema } from "effect";

import { foreign } from "./run";

// Keep this public file contract in sync with Token Gateway's validateSnapshot.
const Status = Schema.Literals([
  "ready", "signed-out", "usage-disabled", "unsupported", "unavailable",
  "unverified", "identity-mismatch", "ambiguous",
]);
type Status = typeof Status.Type;

const definitions = {
  "gemini-5h": { minutes: 300 },
  "gemini-weekly": { minutes: 10080 },
};
const WindowId = Schema.Literals(["gemini-5h", "gemini-weekly"]);
const PublicWindow = Schema.Struct({
  id: WindowId,
  durationMinutes: Schema.Number,
  remainingPercent: Schema.NullOr(Schema.Number),
  resetsAt: Schema.NullOr(Schema.Number),
});
const PublicSnapshot = Schema.Struct({
  label: Schema.Literal("Gemini"),
  status: Status,
  checkedAt: Schema.NullOr(Schema.Number),
  windows: Schema.Array(PublicWindow),
});
export type Snapshot = typeof PublicSnapshot.Type;
const decodePublic = Schema.decodeUnknownOption(PublicSnapshot, { onExcessProperty: "error" });

function emptySnapshot(status: Exclude<Status, "ready">): Snapshot {
  return { label: "Gemini", status, checkedAt: null, windows: [] };
}

function visibleSnapshot(snapshot: Snapshot, now: number): Snapshot {
  return {
    ...snapshot,
    windows: snapshot.windows.map(window =>
      window.resetsAt !== null && window.resetsAt > now
        ? window
        : { ...window, remainingPercent: null, resetsAt: null }),
  };
}

function validTime(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 8_640_000_000_000_000;
}

function percent(value: number): boolean {
  return value >= 0 && value <= 100;
}

function validateSnapshot(input: unknown, now: number): Snapshot {
  const invalid = emptySnapshot("unavailable");
  const decoded = decodePublic(input);
  if (Option.isNone(decoded)) return invalid;
  const snapshot = decoded.value;
  const { status, checkedAt, windows } = snapshot;
  if (status !== "ready") return checkedAt === null && !windows.length ? snapshot : invalid;
  if (!validTime(now) || checkedAt === null || !validTime(checkedAt) || checkedAt > now) return invalid;
  if (!windows.length || new Set(windows.map(w => w.id)).size !== windows.length) return invalid;
  for (const { id, durationMinutes, remainingPercent, resetsAt } of windows) {
    if (durationMinutes !== definitions[id].minutes) return invalid;
    if (remainingPercent !== null && (!percent(remainingPercent) || resetsAt === null)) return invalid;
    if (resetsAt !== null && (!validTime(resetsAt) || resetsAt <= checkedAt)) return invalid;
  }
  return visibleSnapshot(snapshot, now);
}

const maxBytes = 8192;

// Only configuration can hide the section. The file schema excludes this state.
const hidden = { label: "Gemini", status: "hidden", checkedAt: null, windows: [] } as const;

export async function readGeminiSnapshot(path: string | undefined, now: number): Promise<Snapshot | typeof hidden> {
  if (path === "off") return hidden;
  if (!path) return emptySnapshot("signed-out");
  if (!isAbsolute(path)) return emptySnapshot("unavailable");
  try {
    // Check the opened descriptor. A FIFO must not block us before stat.
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxBytes) return emptySnapshot("unavailable");
      // Detect growth after stat and tolerate short reads.
      const buffer = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length <= maxBytes) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length !== stat.size) return emptySnapshot("unavailable");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
      return validateSnapshot(JSON.parse(text), now);
    } finally {
      await file.close();
    }
  } catch (error) {
    return emptySnapshot(error instanceof Error && "code" in error && error.code === "ENOENT"
      ? "signed-out" : "unavailable");
  }
}

export const directGemini = Config.String("DIRECT_GEMINI_SNAPSHOT").pipe(
  Config.option,
  Effect.flatMap(path => Effect.tryPromise({
    try: () => readGeminiSnapshot(Option.getOrUndefined(path), Date.now()),
    catch: foreign("read the Gemini snapshot"),
  })),
  Effect.orElseSucceed(() => emptySnapshot("unavailable")),
);
