import { existsSync } from "node:fs";

import { Config, Data, Effect } from "effect";

import {
  defaultPath,
  openActionLogReadOnly,
  type Query,
  type StoredRecord,
} from "@codecaine-ai/action-log";

import { ForeignFailure } from "./run";

// ActionsResponse stays a TypeScript type: StoredRecord is the action-log package's type.
export interface ActionsResponse {
  /** The action-log file this response read. */
  path: string;
  records: StoredRecord[];
}

/** The URL query parameters GET /api/actions accepts, mapped to action-log filters. */
const FILTER_PARAMS = {
  thread: "threadId",
  target: "target",
  run: "runId",
  since: "since",
  until: "until",
} as const satisfies Record<string, keyof Query>;

/** The action log refused the query, such as a limit or a time it cannot read. The route answers 400. */
export class ActionsQueryError extends Data.TaggedError("ActionsQueryError")<{ readonly message: string }> {}

/** An Error from the action log is a refused query; anything else is foreign. */
const queryFailure = (cause: unknown) =>
  cause instanceof Error
    ? new ActionsQueryError({ message: cause.message })
    : new ForeignFailure({ source: "action log", cause });

/** CODECAINE_ACTION_LOG, else the action log's default path under the home folder. */
const actionLogPath = Config.String("CODECAINE_ACTION_LOG").pipe(
  Config.withDefault(""),
  Config.map((value) => defaultPath(value === "" ? {} : { CODECAINE_ACTION_LOG: value })),
);

/**
 * Reads the machine's action log. A missing file means no MCP server has
 * written yet: the read returns no records and creates nothing, so Observatory
 * never becomes a writer. `CODECAINE_ACTION_LOG` is read per call.
 */
export const readActions = Effect.fn("readActions")(function* (params: URLSearchParams) {
  const path = yield* actionLogPath;
  const filter: Query = {};
  for (const [param, key] of Object.entries(FILTER_PARAMS)) {
    const value = params.get(param);
    if (value) filter[key] = value;
  }
  const limit = params.get("limit");
  if (limit) filter.limit = Number(limit);

  if (!existsSync(path)) {
    const empty: ActionsResponse = { path, records: [] };
    return empty;
  }
  return yield* Effect.acquireUseRelease(
    Effect.try({ try: () => openActionLogReadOnly(path), catch: queryFailure }),
    (log) => Effect.try({ try: (): ActionsResponse => ({ path, records: log.query(filter) }), catch: queryFailure }),
    (log) => Effect.sync(() => log.close()),
  );
});
