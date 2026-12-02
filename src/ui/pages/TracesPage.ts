/**
 * TracesPage — local mode: the kernel traces of one registry project, and one
 * trace as a tree with the detail panel.
 *
 * New traces keep arriving while the page is open, and the trace database can
 * appear after the page opens. So the list is read again every 30 s, and at
 * once when `tracesAvailable` changes. A read never overlaps the one before
 * it, and each has its own deadline. A re-read keeps the selection, and a
 * failed re-read keeps the last list on screen. Landing on the page selects
 * nothing: the list shows at rest until the reader picks a trace.
 *
 * The host keys the page by project, so a new project starts a new page.
 *
 * | Prop    | Type            | Was (React prop) |
 * |---------|-----------------|------------------|
 * | project | RegistryProject | project          |
 */
import { buildTraceSpans, type KernelTraceSessionDetail, type KernelTraceSessionSummary } from "@codecaine-ai/agent-kernel-viewer-core";
import { KernelTraceWorkspace, type TraceWorkspaceRow, type TraceWorkspaceUsageData } from "@codecaine-ai/agent-kernel-viewer-shell/effect";
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Layer, Schema, Stream } from "effect";

import { ApiError, fetchTraceSessionDetail, fetchTraceSessions, viewerApiPrefix } from "../api";
import { RegistryProjectValue, TraceSessionDetailValue, TraceSessionSummaryValue, errorMessage } from "../domain";

/** How often the session list is read again. */
const REFRESH = "30 seconds";
// Allow a slow list read to span several refresh ticks.
const LIST_TIMEOUT = "150 seconds";

const TracesPageProps = Schema.Struct({ project: RegistryProjectValue });

const Status = Schema.Literals(["idle", "loading", "ready", "error"]);

const TracesPageModel = Schema.Struct({
  listStatus: Status,
  sessions: Schema.Array(TraceSessionSummaryValue),
  listError: Schema.NullOr(Schema.String),
  /** The poll the last list read belongs to: a new poll (tracesAvailable changed) reads at once. */
  listKey: Schema.NullOr(Schema.String),
  listPending: Schema.Boolean,
  /** The number of the latest list read: an older read's answer is dropped. */
  listRead: Schema.Number,
  /** The list has loaded once: later reads are quiet. */
  loaded: Schema.Boolean,
  selectedId: Schema.NullOr(Schema.String),
  detailStatus: Status,
  detail: Schema.NullOr(TraceSessionDetailValue),
  detailError: Schema.NullOr(Schema.String),
});
type TracesPageModel = typeof TracesPageModel.Type;

export const TracesPageMessage = UiSchema.TaggedEnum({
  TickedList: { listKey: Schema.String },
  SucceededReadList: { listRead: Schema.Number, sessions: Schema.Array(TraceSessionSummaryValue) },
  FailedReadList: { listRead: Schema.Number, message: Schema.String },
  SelectedRow: { rowId: Schema.String },
  SucceededReadDetail: { sessionId: Schema.String, detail: TraceSessionDetailValue },
  FailedReadDetail: { sessionId: Schema.String, message: Schema.String },
});

/** Reads the project's trace sessions, within the list deadline. */
export class ReadTraceSessions extends Command.Service<ReadTraceSessions>()("observatory/ReadTraceSessions", {
  args: { projectId: Schema.String, listRead: Schema.Number },
  success: TracesPageMessage,
}) {
  static readonly layer = this.toLayer(({ projectId, listRead }) => loadTraceSessions(projectId, listRead));
}

/** Reads the project's trace sessions, within the list deadline, as the message of its answer. */
export const loadTraceSessions = (projectId: string, listRead: number) =>
  fetchTraceSessions(projectId).pipe(
      Effect.timeoutOrElse({ duration: LIST_TIMEOUT, orElse: () => Effect.fail(new ApiError({ message: "Trace session list timed out." })) }),
      Effect.flatMap((body) =>
        Array.isArray(body.trace_sessions)
          ? Effect.succeed(body.trace_sessions)
          : Effect.fail(new ApiError({ message: "Trace API returned an invalid session list." })),
      ),
      Effect.match({
        onSuccess: (sessions) => TracesPageMessage.SucceededReadList({ listRead, sessions }),
      onFailure: (cause) => TracesPageMessage.FailedReadList({ listRead, message: errorMessage(cause, "Trace sessions unavailable.") }),
    }),
  );

/** Reads one trace session's events, Pi sessions and runs. */
export class ReadTraceDetail extends Command.Service<ReadTraceDetail>()("observatory/ReadTraceDetail", {
  args: { projectId: Schema.String, sessionId: Schema.String },
  success: TracesPageMessage,
  // A new selection interrupts the read of the one before, which aborts its request.
  mode: "switch",
}) {
  static readonly layer = this.toLayer(({ projectId, sessionId }) =>
    fetchTraceSessionDetail(projectId, sessionId).pipe(
      Effect.match({
        onSuccess: (detail) => TracesPageMessage.SucceededReadDetail({ sessionId, detail }),
        onFailure: (cause) => TracesPageMessage.FailedReadDetail({ sessionId, message: errorMessage(cause, "Trace detail unavailable.") }),
      }),
    ),
  );
}

function traceSubtitle(session: KernelTraceSessionSummary): string {
  const pieces = [`${session.piSessionCount} pi`, `${session.eventCount} events`, session.updatedAt ?? session.createdAt];
  return pieces.filter(Boolean).join(" · ");
}

// Derived data, built once per answer (React memoized them), so the workspace's props stay equal across renders.
const rowsBySessions = new WeakMap<ReadonlyArray<KernelTraceSessionSummary>, ReadonlyArray<TraceWorkspaceRow>>();
const rowsOf = (sessions: ReadonlyArray<KernelTraceSessionSummary>) => {
  let rows = rowsBySessions.get(sessions);
  if (rows === undefined) {
    rows = sessions.map((session) => ({
      id: session.id,
      title: session.topic ?? session.label ?? session.id,
      subtitle: traceSubtitle(session),
      status: session.status,
    }));
    rowsBySessions.set(sessions, rows);
  }
  return rows;
};

type Spans = ReturnType<typeof buildTraceSpans>;
const NO_SPANS: Spans = [];
const spansByDetail = new WeakMap<KernelTraceSessionDetail, Spans>();
const spansOf = (detail: KernelTraceSessionDetail | null): Spans => {
  if (detail === null) return NO_SPANS;
  let spans = spansByDetail.get(detail);
  if (spans === undefined) {
    spans = buildTraceSpans(detail.events, detail.pi_sessions, detail.agent_runs, detail.containers ?? (detail.container ? [detail.container] : []));
    spansByDetail.set(detail, spans);
  }
  return spans;
};

const usageByDetail = new WeakMap<KernelTraceSessionDetail, TraceWorkspaceUsageData>();
const usageOf = (detail: KernelTraceSessionDetail): TraceWorkspaceUsageData => {
  let usage = usageByDetail.get(detail);
  if (usage === undefined) {
    usage = { container: detail.container ?? null, runs: detail.agent_runs, sessions: detail.pi_sessions };
    usageByDetail.set(detail, usage);
  }
  return usage;
};

const TracesPageDef = Html.component({
  name: "TracesPage",
  props: TracesPageProps,
  model: TracesPageModel,
  message: TracesPageMessage,
});

const listKeyOf = (project: { readonly tracesAvailable?: boolean | undefined }) => `list-${project.tracesAvailable !== false}`;
const toSelectedRow = (rowId: string) => TracesPageMessage.SelectedRow({ rowId });

const noticeClass = "mb-3 shrink-0 rounded-[3px] border px-3 py-2 font-mono";

export const TracesPageNoDeps = TracesPageDef.make({
  init: () => ({
    listStatus: "loading" as const,
    sessions: [],
    listError: null,
    listKey: null,
    listPending: false,
    listRead: 0,
    loaded: false,
    selectedId: null,
    detailStatus: "idle" as const,
    detail: null,
    detailError: null,
  }),
  update: {
    TickedList: ($, { listKey }) => {
      // The same poll waits for its read in flight; a new poll reads at once.
      if ($.model.listPending && $.model.listKey === listKey) return $.model;
      const listRead = $.model.listRead + 1;
      const quiet: Partial<TracesPageModel> = $.model.loaded
        ? {}
        : { listStatus: "loading", sessions: [], selectedId: null, detailStatus: "idle", detail: null, detailError: null };
      return $.set({ ...$.model, ...quiet, listKey, listPending: true, listRead }).run(
        ReadTraceSessions.make({ projectId: $.props.project.id, listRead }),
      );
    },
    SucceededReadList: ($, { listRead, sessions }) =>
      listRead !== $.model.listRead ? $.model : $.evolve({ listStatus: "ready", sessions, listError: null, listPending: false, loaded: true }),
    FailedReadList: ($, { listRead, message }) =>
      listRead !== $.model.listRead
        ? $.model
        : $.evolve({ listStatus: "error", listError: message, listPending: false, sessions: (sessions) => ($.model.loaded ? sessions : []) }),
    SelectedRow: ($, { rowId }) =>
      rowId === $.model.selectedId
        ? $.model
        : $.evolve({ selectedId: rowId, detailStatus: "loading", detail: null, detailError: null }).run(
        ReadTraceDetail.make({ projectId: $.props.project.id, sessionId: rowId }),
      ),
    SucceededReadDetail: ($, { sessionId, detail }) =>
      sessionId !== $.model.selectedId ? $.model : $.evolve({ detailStatus: "ready", detail, detailError: null }),
    FailedReadDetail: ($, { sessionId, message }) =>
      sessionId !== $.model.selectedId ? $.model : $.evolve({ detailStatus: "error", detail: null, detailError: message }),
  },
  subscriptions: ({ props }) => {
    const listKey = listKeyOf(props.project);
    // Named by tracesAvailable: a change starts a new poll, which reads at once.
    return [Subscription.make(listKey, Stream.tick(REFRESH).pipe(Stream.map(() => TracesPageMessage.TickedList({ listKey }))))];
  },
  view: (h, model) => {
    const project = h.props.project;
    const detail = model.detailStatus === "ready" ? model.detail : null;
    const selectedSession =
      model.sessions.find(
        (session) =>
          session.id === model.selectedId ||
          session.containerId === model.selectedId ||
          (detail !== null && (session.id === detail.session.id || session.containerId === detail.session.containerId)),
      ) ?? null;
    const workspaceDetail =
      detail === null
        ? null
        : {
            id: detail.session.id,
            title: selectedSession?.topic ?? selectedSession?.label ?? detail.session.label ?? detail.session.id,
            status: selectedSession?.status ?? detail.session.status ?? "unknown",
            subtitle: selectedSession ? traceSubtitle(selectedSession) : null,
          };
    const errorText = model.listStatus === "error" ? model.listError : model.detailStatus === "error" ? model.detailError : null;
    return h.div.class("flex h-full min-h-0 flex-1 flex-col").children(
      errorText !== null &&
        h.div
          .class(`${noticeClass} border-destructive/40 bg-destructive/10 text-(length:--ds-font-size-ui-xs) text-destructive`)
          .children(errorText),
      !project.live &&
        h.div
          .class(`${noticeClass} border-status-neutral-border bg-status-neutral-fill text-(length:--ds-font-size-ui-2xs) text-status-neutral`)
          .children("Harness not running. Showing traces from the local SQLite database."),
      project.tracesAvailable === false &&
        h.div
          .class(`${noticeClass} border-border bg-card text-(length:--ds-font-size-ui-2xs) text-muted-foreground`)
          .children("No traces yet. The project has not created its trace database."),
      KernelTraceWorkspace(h, {
        key: project.id,
        props: {
          rows: rowsOf(model.sessions),
          selectedRowId: selectedSession?.id ?? model.selectedId,
          detail: workspaceDetail,
          spans: spansOf(detail),
          loading: model.listStatus === "loading" || model.detailStatus === "loading",
          ...(detail === null ? {} : { usageData: usageOf(detail) }),
          apiBase: viewerApiPrefix(project.id),
          labels: { listTitle: `${project.name} traces`, countNoun: "session", rowColumnLabel: "Session" },
        },
        onEmit: (event) => (event._tag === "Selected" ? toSelectedRow(event.rowId) : undefined),
      }),
    );
  },
});

export const TracesPage = TracesPageNoDeps.pipe(Component.provide(Layer.mergeAll(ReadTraceSessions.layer, ReadTraceDetail.layer)));
