/**
 * ActionsPage — local mode's home: every MCP tool call on this machine, from
 * the shared action log, newest first. The thread and target filters apply on
 * Filter (or Enter); a thread or target in a row applies it as a filter.
 *
 * A component with no props. It reads the log on load, and again when the
 * filter changes or on Refresh. Only the latest read applies.
 */
import { placeAttrs } from "@codecaine-ai/design-system/place";
import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema } from "effect";

import { fetchActions, type ActionFilter } from "../api";
import { ActionRecordValue, errorMessage } from "../domain";

const COLUMNS = ["Time", "Thread", "Agent", "Tool", "Target", "Result"] as const;

/** The action log's default query limit (`QUERY_LIMIT`). The UI cannot import it: the package needs bun:sqlite. */
const READ_CAP = 1000;

const inputClass =
  "h-(--ds-control-height-lg) min-w-0 flex-1 rounded-[2px] border border-border bg-background px-2 font-mono text-(length:--ds-font-size-ui-xs) text-foreground placeholder:text-muted-foreground";
const buttonClass =
  "flex h-(--ds-control-height-lg) items-center rounded-[2px] border border-border bg-card px-3 font-mono text-(length:--ds-font-size-ui-2xs) font-bold uppercase tracking-[0.08em] text-muted-foreground hover:text-foreground";

const Filter = Schema.Struct({ thread: Schema.String, target: Schema.String });
type Filter = typeof Filter.Type;
const NO_FILTER: Filter = { thread: "", target: "" };

const ActionsPageModel = Schema.Struct({
  draft: Filter,
  filter: Filter,
  status: Schema.Literals(["loading", "ready", "error"]),
  path: Schema.String,
  /** Newest first. */
  records: Schema.Array(ActionRecordValue),
  message: Schema.NullOr(Schema.String),
  /** The number of the latest read: an older read's answer is dropped. */
  read: Schema.Number,
});
type ActionsPageModel = typeof ActionsPageModel.Type;

export const ActionsPageMessage = UiSchema.TaggedEnum({
  ChangedThread: { value: Schema.String },
  ChangedTarget: { value: Schema.String },
  SubmittedFilter: {},
  ClickedClear: {},
  ClickedRefresh: {},
  ClickedFilterLink: { filter: Filter },
  SucceededReadActions: { read: Schema.Number, path: Schema.String, records: Schema.Array(ActionRecordValue) },
  FailedReadActions: { read: Schema.Number, message: Schema.String },
});
type ActionsPageMessage = typeof ActionsPageMessage.Type;

const filterOf = ({ thread, target }: Filter): ActionFilter => ({ thread, target });

/** Reads the action log for a filter. */
export class ReadActions extends Command.Service<ReadActions>()("observatory/ReadActions", {
  args: { read: Schema.Number, filter: Filter },
  success: ActionsPageMessage,
  // A new filter or Refresh interrupts the read before it, which aborts its request.
  mode: "switch",
}) {
  static readonly layer = this.toLayer(({ read, filter }) =>
    fetchActions(filterOf(filter)).pipe(
      Effect.match({
        onSuccess: ({ path, records }) => ActionsPageMessage.SucceededReadActions({ read, path, records: [...records].reverse() }),
        onFailure: (cause) => ActionsPageMessage.FailedReadActions({ read, message: errorMessage(cause, "Action log unavailable.") }),
      }),
    ),
  );
}

const ActionsPageDef = Html.component({
  name: "ActionsPage",
  props: Schema.Struct({}),
  model: ActionsPageModel,
  message: ActionsPageMessage,
});

type H = Html.H<ActionsPageMessage>;

/** Applies a filter, trimmed, to the inputs and the read. */
const applied = (model: ActionsPageModel, next: Filter): ActionsPageModel => {
  const trimmed = { thread: next.thread.trim(), target: next.target.trim() };
  return { ...model, draft: trimmed, filter: trimmed, status: "loading", read: model.read + 1 };
};

const readOf = (model: ActionsPageModel) => ReadActions.make({ read: model.read, filter: model.filter });

const FilterLink = (h: H, { label, filter }: { readonly label: string; readonly filter: Filter }) =>
  h.button
    .attr("type", "button")
    .attr("title", `Filter by ${label}`)
    .on("click", ActionsPageMessage.ClickedFilterLink({ filter }))
    .class("min-h-8 max-w-full truncate text-left hover:text-status-info hover:underline")
    .children(label);

const PanelMessage = (h: H, { text, tone = "muted" }: { readonly text: string; readonly tone?: "muted" | "error" }) =>
  h.div
    .class("flex flex-1 items-center justify-center p-6 font-mono")
    .children(h.p.class(`text-(length:--ds-font-size-ui-xs) ${tone === "error" ? "text-destructive" : "text-muted-foreground"}`).children(text));

export const ActionsPageNoDeps = ActionsPageDef.make({
  init: ($) => {
    const model: ActionsPageModel = { draft: NO_FILTER, filter: NO_FILTER, status: "loading", path: "", records: [], message: null, read: 1 };
    return $.set(model).run(readOf(model));
  },
  update: {
    ChangedThread: ($, { value }) => $.evolve({ draft: (draft) => ({ ...draft, thread: value }) }),
    ChangedTarget: ($, { value }) => $.evolve({ draft: (draft) => ({ ...draft, target: value }) }),
    SubmittedFilter: ($) => {
      const next = applied($.model, $.model.draft);
      return $.set(next).run(readOf(next));
    },
    ClickedClear: ($) => {
      const next = applied($.model, NO_FILTER);
      return $.set(next).run(readOf(next));
    },
    ClickedFilterLink: ($, { filter }) => {
      const next = applied($.model, filter);
      return $.set(next).run(readOf(next));
    },
    ClickedRefresh: ($) => {
      const next: ActionsPageModel = { ...$.model, status: "loading", read: $.model.read + 1 };
      return $.set(next).run(readOf(next));
    },
    SucceededReadActions: ($, { read, path, records }) => (read !== $.model.read ? $.model : $.evolve({ status: "ready", path, records, message: null })),
    FailedReadActions: ($, { read, message }) => (read !== $.model.read ? $.model : $.evolve({ status: "error", message })),
  },
  view: (h, model) =>
    h.section.class("flex h-full min-h-0 flex-col rounded-[3px] border border-border bg-card").children(
      h.form
        .on("submit", ActionsPageMessage.SubmittedFilter(), { preventDefault: "always" })
        .class("flex shrink-0 items-center gap-2 border-b border-border px-3 py-2")
        .children(
          h.input
            .attr("aria-label", "Thread id")
            .attr("placeholder", "Thread id")
            .value(model.draft.thread)
            .on("input", (input) => ActionsPageMessage.ChangedThread({ value: input.value }))
            .class(inputClass),
          h.input
            .attr("aria-label", "Target")
            .attr("placeholder", "Target, such as canvases/payments-flow")
            .value(model.draft.target)
            .on("input", (input) => ActionsPageMessage.ChangedTarget({ value: input.value }))
            .class(inputClass),
          h.button.attr("type", "submit").class(buttonClass).children("Filter"),
          h.button.attr("type", "button").class(buttonClass).on("click", ActionsPageMessage.ClickedClear()).children("Clear"),
          h.button.attr("type", "button").class(buttonClass).on("click", ActionsPageMessage.ClickedRefresh()).children("Refresh"),
        ),
      model.status === "loading"
        ? PanelMessage(h, { text: "Reading the action log…" })
        : model.status === "error"
          ? PanelMessage(h, { text: model.message ?? "Action log unavailable.", tone: "error" })
          : model.records.length === 0
            ? PanelMessage(h, { text: `No actions match. Source: ${model.path}` })
            : [
                h.div
                  .attr("tabindex", "0")
                  .class("observatory-scroll-region min-h-0 flex-1 overflow-auto")
                  .children(
                    h.table.class("w-full border-collapse font-mono text-(length:--ds-font-size-ui-xs)").children(
                      h.thead.class("sticky top-0 bg-card").children(
                        h.tr.class("border-b border-border text-left").children(
                          COLUMNS.map((column) =>
                            h.th
                              .key(column)
                              .class("px-3 py-2 text-(length:--ds-font-size-ui-2xs) font-bold uppercase tracking-[0.1em] text-muted-foreground")
                              .children(column),
                          ),
                        ),
                      ),
                      h.tbody.children(
                        model.records.map((record) =>
                          h.tr
                            .key(String(record.id))
                            .attrs(placeAttrs("action", String(record.id)))
                            .class("border-b border-border/60 align-middle")
                            .children(
                              h.td
                                .class("whitespace-nowrap px-3 py-1.5 text-muted-foreground")
                                .children(h.time.attr("datetime", record.at).attr("title", record.at).children(new Date(record.at).toLocaleString())),
                              h.td
                                .class("max-w-48 truncate px-3 py-0")
                                .children(
                                  record.threadId
                                    ? FilterLink(h, { label: record.threadId, filter: { ...model.filter, thread: record.threadId } })
                                    : h.span.class("text-muted-foreground").children("-"),
                                ),
                              h.td.class("whitespace-nowrap px-3 py-1.5").children(record.agent),
                              h.td.class("whitespace-nowrap px-3 py-1.5").children(record.tool),
                              h.td
                                .class("max-w-64 truncate px-3 py-0")
                                .children(FilterLink(h, { label: record.target, filter: { ...model.filter, target: record.target } })),
                              h.td.class("px-3 py-1.5 text-muted-foreground").children(record.result),
                            ),
                        ),
                      ),
                    ),
                  ),
                h.footer
                  .class("shrink-0 border-t border-border px-3 py-1.5 font-mono text-(length:--ds-font-size-ui-2xs) text-muted-foreground")
                  .children(
                    `${model.records.length} actions · ${model.path}`,
                    model.records.length >= READ_CAP ? ` · capped at the oldest ${READ_CAP}. Filter to narrow.` : null,
                  ),
              ],
    ),
});

export const ActionsPage = ActionsPageNoDeps.pipe(Component.provide(ReadActions.layer));
