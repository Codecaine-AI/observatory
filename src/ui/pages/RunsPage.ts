/**
 * RunsPage — the engine runs of the Archon home, newest first, and one run as
 * a tree with the detail panel: the same workspace as the kernel Traces page.
 *
 * A run keeps changing after it starts: its status, and gateway rows that
 * arrive minutes after their calls. So the list and the open run are read
 * again every 30 s. A read never overlaps the one before it, and each read has
 * its own deadline. A failed re-read keeps the last list, and the open run,
 * on screen. In server mode an open run hides the list for good, so the list
 * is read again only until the run shows, and while the run's re-reads fail.
 */
import { reviveEngineRun } from "@codecaine-ai/agent-kernel-viewer-read-service/wire";
import { KernelTraceWorkspace, RunTargetValue, type RunTarget, type TraceWorkspaceRow } from "@codecaine-ai/agent-kernel-viewer-shell/effect";
import type { RunSessionAnswer } from "@codecaine-ai/agent-kernel-viewer-core";
import { GetJson, UtcTime, formatDetailTime, formatLocalTime, jsonArgs, resourceState } from "@codecaine-ai/agent-kernel-viewer-ui/effect";
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema, Stream } from "effect";

import { ARCHON_HOME_KERNEL_PREFIX, ApiError, ENGINE_RUNS_API_PREFIX, fetchEngineRun, fetchEngineRuns } from "../api";
import { EngineRunSummaryValue, RouteValue, TraceSpansValue, errorMessage, runKeyOf, type EngineRunSummary } from "../domain";
import { RunSessionLink, runSessionUrl } from "./RunSessionLink";

/** How often the list and the open run are read again. */
const REFRESH = "30 seconds";
// Allow the server's 130-second ClickHouse request deadline plus response time.
const RUN_READ_TIMEOUT = "150 seconds";

const RunsPageProps = Schema.Struct({
  /** The open run, from the route; null shows the list. */
  run: Schema.NullOr(RunTargetValue),
  /** Server mode: the open run's header links to the Session that holds the run. */
  sessionLinks: Schema.optionalKey(Schema.Boolean),
});
type RunsPageProps = typeof RunsPageProps.Type;

const ListState = Schema.Literals(["loading", "ready", "error"]);
const RunState = Schema.Literals(["loading", "ready", "error"]);

const RunsPageModel = Schema.Struct({
  list: ListState,
  runs: Schema.Array(EngineRunSummaryValue),
  listError: Schema.NullOr(Schema.String),
  listPending: Schema.Boolean,
  /** The run the fields below belong to (`engine/runId`), or null before the first run read. */
  runKey: Schema.NullOr(Schema.String),
  runState: RunState,
  runSummary: Schema.NullOr(EngineRunSummaryValue),
  spans: TraceSpansValue,
  runError: Schema.NullOr(Schema.String),
  /** A read of the open run is in flight. */
  runPending: Schema.Boolean,
  /** The open run has shown once: later reads are quiet. */
  shown: Schema.Boolean,
  /** The last read of the open run failed. */
  runFailed: Schema.Boolean,
});
type RunsPageModel = typeof RunsPageModel.Type;

export const RunsPageMessage = UiSchema.TaggedEnum({
  TickedList: {},
  SucceededReadList: { runs: Schema.Array(EngineRunSummaryValue) },
  FailedReadList: { message: Schema.String },
  TickedRun: { runKey: Schema.String, run: RunTargetValue },
  SucceededReadRun: { runKey: Schema.String, run: EngineRunSummaryValue, spans: TraceSpansValue },
  FailedReadRun: { runKey: Schema.String, message: Schema.String },
  SelectedRow: { rowId: Schema.String },
  RequestedBack: {},
  RequestedSession: { route: RouteValue },
});
type RunsPageMessage = typeof RunsPageMessage.Type;

export const RunsPageEvents = UiSchema.TaggedEnum({
  RequestedRun: { run: Schema.NullOr(RunTargetValue) },
  NamedPage: { runKey: Schema.String, title: Schema.NullOr(Schema.String) },
  RequestedRoute: { route: RouteValue },
});
export type RunsPageEvents = typeof RunsPageEvents.Type;

/** A run's row in the list has the run key as its id. */
const rowId = runKeyOf;

/** Reads the run list, within its deadline, as the message of its answer. */
export const loadRunList = fetchEngineRuns.pipe(
  Effect.timeoutOrElse({ duration: RUN_READ_TIMEOUT, orElse: () => Effect.fail(new ApiError({ message: "Engine run list read timed out." })) }),
  Effect.flatMap((body) =>
    Array.isArray(body.engine_runs) ? Effect.succeed(body.engine_runs) : Effect.fail(new ApiError({ message: "The engine run API returned an invalid run list." })),
  ),
  Effect.match({
    onSuccess: (runs) => RunsPageMessage.SucceededReadList({ runs }),
    onFailure: (cause) => RunsPageMessage.FailedReadList({ message: errorMessage(cause, "Engine runs unavailable.") }),
  }),
);

export const ReadRunList = Command.make("ReadRunList", { args: {} }, () => loadRunList);

/** Reads one run as a span tree, within its deadline, as the message of its answer. */
export const loadRun = (runKey: string, run: RunTarget) =>
  fetchEngineRun(run.engine, run.runId).pipe(
    Effect.timeoutOrElse({ duration: RUN_READ_TIMEOUT, orElse: () => Effect.fail(new ApiError({ message: "Engine run read timed out." })) }),
    Effect.flatMap((body) => Effect.try({ try: () => reviveEngineRun(body), catch: () => new ApiError({ message: "Engine run unavailable." }) })),
    Effect.match({
      onSuccess: (revived) => RunsPageMessage.SucceededReadRun({ runKey, run: revived.run, spans: revived.spans }),
      onFailure: (cause) => RunsPageMessage.FailedReadRun({ runKey, message: errorMessage(cause, "Engine run unavailable.") }),
    }),
  );

// `switch`: a read of another run interrupts the read before it, which aborts its request.
export const ReadRun = Command.make("ReadRun", { args: { runKey: Schema.String, run: RunTargetValue }, mode: "switch" }, ({ runKey, run }) =>
  loadRun(runKey, run),
);

/**
 * `run c5993f42 · 2026-11-17 11:53:37 UTC`: the short run id and the start
 * time in UTC, in both modes. The row's hover title gives the local time.
 */
export function runSubtitle(run: Pick<EngineRunSummary, "runId" | "startedAt">): string {
  const pieces = [`run ${run.runId.slice(0, 8)}`];
  if (run.startedAt) pieces.push(formatDetailTime(run.startedAt));
  return pieces.join(" · ");
}

/** The open run's name for the heading and the tab: shown only once its read is in. */
const titleOf = (model: RunsPageModel): string | null =>
  model.runState === "ready" && model.runSummary !== null ? (model.runSummary.workflowName ?? model.runSummary.runId) : null;

/** NamedPage when the open run's name, or the run it names, changed. */
const namedEvents = (before: RunsPageModel, next: RunsPageModel): ReadonlyArray<RunsPageEvents> => {
  const title = titleOf(next);
  return next.runKey !== null && (titleOf(before) !== title || before.runKey !== next.runKey)
    ? [RunsPageEvents.NamedPage({ runKey: next.runKey, title })]
    : [];
};

const rowsByRuns = new WeakMap<ReadonlyArray<EngineRunSummary>, ReadonlyArray<TraceWorkspaceRow>>();
const rowsOf = (runs: ReadonlyArray<EngineRunSummary>): ReadonlyArray<TraceWorkspaceRow> => {
  let rows = rowsByRuns.get(runs);
  if (rows === undefined) {
    rows = runs.map((summary) => ({
      id: rowId(summary),
      title: summary.workflowName ?? summary.runId,
      subtitle: runSubtitle(summary),
      ...(summary.startedAt ? { subtitleTitle: formatLocalTime(summary.startedAt) } : {}),
      status: summary.status ?? "unknown",
      badge: summary.engine,
    }));
    rowsByRuns.set(runs, rows);
  }
  return rows;
};

const LABELS = {
  listTitle: "Engine runs",
  countNoun: "run",
  rowColumnLabel: "Run",
  backLabel: "All runs",
  emptyList: "No engine runs found.",
  loadingTrace: "Loading engine run...",
};

const NO_SPANS: RunsPageModel["spans"] = [];

const RunsPageDef = Html.component({
  name: "RunsPage",
  props: RunsPageProps,
  model: RunsPageModel,
  message: RunsPageMessage,
  events: RunsPageEvents,
  queries: {
    // Server mode: the Session that holds the open run, for the link in its header.
    runSession: {
      query: GetJson,
      args: ({ props }) => jsonArgs(props.sessionLinks === true && props.run !== null ? runSessionUrl(props.run) : null),
    },
  },
});

/**
 * False while the list has no use: in server mode, once the open run shows.
 * There, Back leaves this page for the Workflows tab. In local mode, Back and
 * then Forward can show the list with a run open. A failed run re-read is
 * quiet, so the list is read again then, and its error tells of the outage.
 */
const needsList = (props: RunsPageProps, model: RunsPageModel): boolean =>
  props.sessionLinks !== true || props.run === null || model.runKey !== rowId(props.run) || !model.shown || model.runFailed;

const toSelectedRow = (rowId: string) => RunsPageMessage.SelectedRow({ rowId });

const RunsPageNoDeps = RunsPageDef.make({
  init: () => ({
    list: "loading" as const,
    runs: [],
    listError: null,
    listPending: false,
    runKey: null,
    runState: "loading" as const,
    runSummary: null,
    spans: NO_SPANS,
    runError: null,
    runPending: false,
    shown: false,
    runFailed: false,
  }),
  update: {
    TickedList: ($) => ($.model.listPending ? $.model : $.evolve({ listPending: true }).run(ReadRunList.make({}))),
    SucceededReadList: ($, { runs }) => $.evolve({ list: "ready", runs, listError: null, listPending: false }),
    FailedReadList: ($, { message }) => $.evolve({ list: "error", listError: message, listPending: false }),
    TickedRun: ($, { runKey, run }) => {
      // A new run starts over: its first read shows the loading state, and an older read's answer is dropped.
      if ($.model.runKey !== runKey) {
        const next: RunsPageModel = {
          ...$.model,
          runKey,
          runState: "loading",
          runSummary: null,
          spans: NO_SPANS,
          runError: null,
          runPending: true,
          shown: false,
          runFailed: false,
        };
        return $.set(next)
          .emit(...namedEvents($.model, next))
          .run(ReadRun.make({ runKey, run }));
      }
      if ($.model.runPending) return $.model;
      const next: RunsPageModel = { ...$.model, runPending: true, ...($.model.shown ? {} : { runState: "loading" as const }) };
      return $.set(next)
        .emit(...namedEvents($.model, next))
        .run(ReadRun.make({ runKey, run }));
    },
    SucceededReadRun: ($, { runKey, run, spans }) => {
      if (runKey !== $.model.runKey) return $.model;
      const next: RunsPageModel = { ...$.model, runState: "ready", runSummary: run, spans, runError: null, runPending: false, shown: true, runFailed: false };
      return $.set(next).emit(...namedEvents($.model, next));
    },
    FailedReadRun: ($, { runKey, message }) => {
      if (runKey !== $.model.runKey) return $.model;
      // A failed re-read keeps the open run on screen.
      if ($.model.shown) return $.evolve({ runPending: false, runFailed: true });
      const next: RunsPageModel = { ...$.model, runState: "error", runError: message, runPending: false, runFailed: true };
      return $.set(next).emit(...namedEvents($.model, next));
    },
    SelectedRow: ($, { rowId: id }) => {
      const summary = $.model.runs.find((candidate) => rowId(candidate) === id);
      if (summary === undefined) return $.model;
      const requested = RunsPageEvents.RequestedRun({ run: { engine: summary.engine, runId: summary.runId } });
      // A second click on the open run keeps its read. Another run cuts it.
      if ($.props.run !== null && rowId($.props.run) === id) return $.emit(requested);
      return $.evolve({ runPending: false }).emit(requested).run(Command.interrupt(ReadRun));
    },
    // Leaving a run gives up its read in flight, which then never answers, so reopening the run must read again.
    RequestedBack: ($) => $.evolve({ runPending: false }).emit(RunsPageEvents.RequestedRun({ run: null })).run(Command.interrupt(ReadRun)),
    RequestedSession: ($, { route }) => $.emit(RunsPageEvents.RequestedRoute({ route })),
  },
  subscriptions: ({ props, model }) => {
    const run = props.run;
    return [
      needsList(props, model) && Subscription.make("list", Stream.tick(REFRESH).pipe(Stream.map(() => RunsPageMessage.TickedList()))),
      // Named by the run, so a new run starts a new poll and reads at once.
      run !== null &&
        Subscription.make(
          `run-${rowId(run)}`,
          Stream.tick(REFRESH).pipe(Stream.map(() => RunsPageMessage.TickedRun({ runKey: rowId(run), run }))),
        ),
    ];
  },
  view: (h, model) => {
    const props: RunsPageProps = h.props;
    const run = props.run;
    // The run fields belong to the open run only: a run that has not read yet shows as loading.
    const current = run !== null && model.runKey === rowId(run);
    const runState = run === null ? "idle" : current ? model.runState : "loading";
    const shown = current && runState === "ready" ? model.runSummary : null;
    const detail =
      shown === null
        ? null
        : { id: rowId(shown), title: shown.workflowName ?? shown.runId, status: shown.status ?? "unknown", subtitle: runSubtitle(shown) };
    const errorText = model.list === "error" && needsList(props, model) ? model.listError : current && runState === "error" ? model.runError : null;
    return h.div.class("flex h-full min-h-0 flex-1 flex-col").children(
      errorText !== null &&
        h.div
          .class(
            "mb-3 shrink-0 rounded-[var(--ds-radius-base)] border border-destructive/40 bg-destructive/10 px-3 py-2 font-mono text-(length:--ds-font-size-ui-xs) text-destructive",
          )
          .children(errorText),
      KernelTraceWorkspace(h, {
        props: {
          rows: rowsOf(model.runs),
          selectedRowId: run === null ? null : rowId(run),
          detail,
          spans: shown === null ? NO_SPANS : model.spans,
          loading: model.list === "loading" || runState === "loading",
          handlesBack: true,
          apiBase: ARCHON_HOME_KERNEL_PREFIX,
          engineApiBase: ENGINE_RUNS_API_PREFIX,
          labels: LABELS,
        },
        onEmit: (event) =>
          event._tag === "Selected" ? toSelectedRow(event.rowId) : event._tag === "RequestedBack" ? RunsPageMessage.RequestedBack() : undefined,
        slots: {
          detailHeaderExtras:
            shown === null || run === null
              ? []
              : h.span.class("flex min-w-0 items-center gap-3").children(
                  props.sessionLinks === true &&
                    RunSessionLink(h, {
                      answer: resourceState<RunSessionAnswer>(runSessionUrl(run), h.queries.runSession),
                      onOpen: (route) => RunsPageMessage.RequestedSession({ route }),
                    }),
                  shown.startedAt
                    ? h.span
                        .attr("data-run-started", "")
                        .class("whitespace-nowrap font-mono text-(length:--ds-font-size-ui-xs) text-muted-foreground")
                        .children("started ", UtcTime(h, { iso: shown.startedAt, withSeconds: true }), " UTC")
                    : null,
                ),
        },
      }),
    );
  },
});

export const RunsPage = RunsPageNoDeps.pipe(Component.provide(GetJson.layer));
