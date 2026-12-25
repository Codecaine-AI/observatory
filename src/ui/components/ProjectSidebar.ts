/**
 * ProjectSidebar — local mode: the registered projects, each with its state,
 * Start or Stop, the logs of a crashed run, and the link to its Traces page;
 * the registry's Refresh; the API it reads and the theme switch.
 *
 * A view function. Its args are plain data and the host's messages.
 *
 * ProjectLogsDisclosure is a component: it reads a project's logs the first
 * time it opens.
 */
import { placeAttrs } from "@codecaine-ai/design-system/place";
import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema } from "effect";

import { fetchProjectLogs, type RegistryProject } from "../api";
import { apiLabel } from "../apiOrigin";
import { errorMessage } from "../domain";
import { isPlainLinkPress, routePath } from "../router";
import type { Theme } from "../theme";

/** A Start or Stop in flight, or the error of the last one. */
export const ProjectActionStateValue = Schema.Struct({
  kind: Schema.Literals(["start", "stop"]),
  pending: Schema.Boolean,
  error: Schema.optionalKey(Schema.String),
});
export type ProjectActionState = typeof ProjectActionStateValue.Type;

/** A Start is in flight. */
export const isStartPending = (action: ProjectActionState): boolean => action.pending && action.kind === "start";

/** The project starts, or its Start is in flight: the sidebar says so, and LocalApp reads the registry each second. */
export const isStarting = (project: RegistryProject, action?: ProjectActionState): boolean =>
  project.managed.state === "starting" || (action !== undefined && isStartPending(action));

const isCrashed = (project: RegistryProject): boolean => project.managed.state === "failed" || project.managed.state === "exited";

type ProjectLifecycleTone = "success" | "warning" | "destructive" | "neutral";

export function projectLifecycle(project: RegistryProject, action?: ProjectActionState): { label: string; tone: ProjectLifecycleTone } {
  if (project.live) return { label: "Online", tone: "success" };
  if (isStarting(project, action)) return { label: "Starting…", tone: "warning" };
  if (isCrashed(project)) return { label: "Crashed", tone: "destructive" };
  return { label: "Offline", tone: "neutral" };
}

export function projectLifecycleBadgeClass(tone: ProjectLifecycleTone): string {
  if (tone === "success") return "border-status-success-border bg-status-success-fill/30 text-status-success";
  if (tone === "warning") return "border-status-warning-border bg-status-warning-fill/30 text-status-warning";
  if (tone === "destructive") return "border-destructive/40 bg-destructive/10 text-destructive";
  return "border-status-neutral-border bg-status-neutral-fill text-status-neutral";
}

function dotClass(tone: ProjectLifecycleTone): string {
  if (tone === "success") return "bg-status-success shadow-[0_0_4px_rgb(84_214_147/0.45)]";
  if (tone === "warning") return "bg-status-warning";
  if (tone === "destructive") return "bg-destructive";
  return "bg-muted-foreground/40";
}

// ---------------------------------------------------------------------------
// ProjectLogsDisclosure
// ---------------------------------------------------------------------------

const LogsProps = Schema.Struct({ projectId: Schema.String, exitCode: Schema.optionalKey(Schema.Number) });

const LogsModel = Schema.Struct({
  status: Schema.Literals(["idle", "loading", "ready", "error"]),
  lines: Schema.Array(Schema.String),
  message: Schema.NullOr(Schema.String),
});

const LogsMessage = UiSchema.TaggedEnum({
  ToggledLogs: { open: Schema.Boolean },
  SucceededReadLogs: { lines: Schema.Array(Schema.String) },
  FailedReadLogs: { message: Schema.String },
});

/** Reads the captured output of a project's last run. */
export class ReadProjectLogs extends Command.Service<ReadProjectLogs>()("observatory/ReadProjectLogs", {
  args: { projectId: Schema.String },
  success: LogsMessage,
}) {
  static readonly layer = this.toLayer(({ projectId }) =>
    fetchProjectLogs(projectId).pipe(
      Effect.match({
        onSuccess: (lines) => LogsMessage.SucceededReadLogs({ lines }),
        onFailure: (cause) => LogsMessage.FailedReadLogs({ message: errorMessage(cause, "Logs unavailable.") }),
      }),
    ),
  );
}

export const ProjectLogsDisclosureNoDeps = Html.component({
  name: "ProjectLogsDisclosure",
  props: LogsProps,
  model: LogsModel,
  message: LogsMessage,
}).make({
  init: () => ({ status: "idle" as const, lines: [], message: null }),
  update: {
    // The first open reads the logs; later opens show the same answer.
    ToggledLogs: ($, { open }) =>
      !open || $.model.status !== "idle" ? $.model : $.evolve({ status: "loading" }).run(ReadProjectLogs.make({ projectId: $.props.projectId })),
    SucceededReadLogs: ($, { lines }) => $.evolve({ status: "ready", lines, message: null }),
    FailedReadLogs: ($, { message }) => $.evolve({ status: "error", lines: [], message }),
  },
  view: (h, model) =>
    h.details
      .class("border-b border-border/70 bg-destructive/5 px-3 py-2 font-mono")
      .on("toggle", ({ open }) => LogsMessage.ToggledLogs({ open }))
      .children(
        h.summary
          .class("cursor-pointer text-(length:--ds-font-size-ui-2xs) font-bold uppercase tracking-[0.08em] text-destructive")
          .children(`Logs${h.props.exitCode !== undefined ? ` · exit ${h.props.exitCode}` : ""}`),
        model.status === "loading"
          ? h.p.class("mt-2 text-(length:--ds-font-size-ui-2xs) text-muted-foreground").children("Loading…")
          : model.status === "error"
            ? h.p.class("mt-2 text-(length:--ds-font-size-ui-2xs) leading-4 text-destructive").children(model.message ?? "Logs unavailable.")
            : model.status === "ready"
              ? h.pre
                  .class(
                    "mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-[2px] border border-border bg-background p-2 text-(length:--ds-font-size-ui-2xs) leading-4 text-muted-foreground",
                  )
                  .children(model.lines.length > 0 ? model.lines.join("\n") : "No output captured.")
              : null,
      ),
});

const ProjectLogsDisclosure = ProjectLogsDisclosureNoDeps.pipe(Component.provide(ReadProjectLogs.layer));

// ---------------------------------------------------------------------------
// ProjectSidebar
// ---------------------------------------------------------------------------

export interface ProjectSidebarArgs<M> {
  readonly projects: ReadonlyArray<RegistryProject>;
  /** Why the registry could not be read, when the last refresh failed. */
  readonly error: string | null;
  /** The project the Traces page shows, or null on the other pages. */
  readonly selectedProjectId: string | null;
  readonly actions: Readonly<Record<string, ProjectActionState>>;
  readonly theme: Theme;
  readonly refreshing: boolean;
  readonly onOpenTraces: (projectId: string) => M;
  readonly onAction: (projectId: string, kind: "start" | "stop") => M;
  readonly onToggleTheme: M;
  readonly onRefresh: M;
}

/** The highest pid of 64-bit Linux. macOS stays below 100,000. */
const MAX_PID = 4_194_304;

/**
 * The command that stops a run by hand, the whole process group at once, or null when its pid does not lead
 * the group. `kill -9 -- -1` and `-0` reach far more than one run, so no such pid gets a command, and none
 * above MAX_PID: some kill commands cut a larger number to 32 bits, which can make it -1.
 */
const killGroupCommand = ({ managed: { pid, leadsGroup } }: RegistryProject): string | null =>
  leadsGroup === true && pid !== undefined && Number.isInteger(pid) && pid > 1 && pid <= MAX_PID ? `kill -9 -- -${pid}` : null;

/** The parts of one project's row: its state, Start or Stop, its logs and its Traces link. */
const ProjectRowParts = <M>(h: Html.H<M>, args: ProjectSidebarArgs<M>, project: RegistryProject) => {
  const selected = project.id === args.selectedProjectId;
  const action = args.actions[project.id];
  const lifecycle = projectLifecycle(project, action);
  const supervisorOwned = project.managed.pid !== undefined;
  const killGroup = killGroupCommand(project);
  const showStart = !project.live && !supervisorOwned && project.managed.state !== "starting" && project.launchable;
  return [
      h.div.class("flex items-center gap-2 border-b border-border/70 px-3 py-2").children(
        h.span.attr("aria-hidden", "true").class(`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass(lifecycle.tone)}`),
        h.span.class("min-w-0 flex-1 truncate font-mono text-(length:--ds-font-size-ui-xs) font-bold").children(project.name),
        h.span
          .class(
            `rounded-[2px] border px-1 py-0.5 font-mono text-(length:--ds-font-size-ui-2xs) font-bold uppercase tracking-[0.08em] ${projectLifecycleBadgeClass(lifecycle.tone)}`,
          )
          .children(lifecycle.label),
      ),
      (supervisorOwned || showStart || action?.error) &&
        h.div.class("border-b border-border/70 px-3 py-2 font-mono").children(
          (supervisorOwned || showStart) &&
            h.button
              .attr("type", "button")
              .disabled(action?.pending === true)
              .on("click", args.onAction(project.id, supervisorOwned ? "stop" : "start"))
              .class(
                "rounded-[2px] border border-border bg-card px-2 py-1 text-(length:--ds-font-size-ui-2xs) font-bold uppercase tracking-[0.08em] text-muted-foreground hover:text-foreground disabled:opacity-50",
              )
              .children(action?.pending ? (action.kind === "start" ? "Starting…" : "Stopping…") : supervisorOwned ? "Stop" : "Start"),
          killGroup !== null &&
            h.p
              .attr("data-kill-group", "")
              .attr("title", "Stops the whole process group of this run by hand")
              .class("mt-1.5 text-(length:--ds-font-size-ui-2xs) leading-4 text-muted-foreground")
              .children(`pid ${project.managed.pid} · `, h.code.class("select-all whitespace-nowrap text-foreground").children(killGroup)),
          action?.error && h.p.class("mt-1.5 text-(length:--ds-font-size-ui-2xs) leading-4 text-destructive").children(action.error),
        ),
      isCrashed(project) &&
        ProjectLogsDisclosure(h, {
          key: `logs:${project.id}`,
          props: { projectId: project.id, ...(project.managed.exitCode === undefined ? {} : { exitCode: project.managed.exitCode }) },
        }),
      h.a
        .attr("href", routePath({ page: "traces", projectId: project.id }))
        .attr("aria-current", selected ? "page" : undefined)
        .on("click", (press) => (isPlainLinkPress(press) ? args.onOpenTraces(project.id) : undefined), { preventDefault: true })
        .class(
          `block w-full bg-card px-3 py-2 text-left font-mono text-(length:--ds-font-size-ui-2xs) font-bold uppercase tracking-[0.1em] transition-colors ${
            selected ? "text-status-info" : "text-muted-foreground hover:bg-muted/35 hover:text-foreground"
          }`,
        )
        .children("Traces"),
  ];
};

const rowClass = (selected: boolean) =>
  `overflow-hidden rounded-[3px] border [&>*:last-child]:border-b-0 ${selected ? "border-status-info-border bg-status-info-fill/20" : "border-border bg-background/30"}`;

export const ProjectSidebar = <M>(h: Html.H<M>, args: ProjectSidebarArgs<M>) =>
  h.aside.class("flex h-full w-64 shrink-0 flex-col border-r border-border bg-card").children(
    h.header.class("border-b border-border px-5 py-4").children(
      h.p.class("font-mono text-(length:--ds-font-size-ui-2xs) font-bold uppercase tracking-[0.22em] text-muted-foreground").children("Local development"),
      h.h1.class("mt-1 font-display text-[15px] font-bold uppercase tracking-[0.14em]").children("Observatory"),
    ),
    h.div.class("flex items-center justify-between px-4 pb-2 pt-4").children(
      h.h2.class("font-mono text-(length:--ds-font-size-ui-2xs) font-bold uppercase tracking-[0.16em] text-muted-foreground").children("Projects"),
      h.button
        .attr("type", "button")
        .class(
          "flex h-(--ds-control-height-lg) items-center rounded-[2px] border border-border px-2 font-mono text-(length:--ds-font-size-ui-2xs) uppercase tracking-[0.08em] text-muted-foreground hover:text-foreground disabled:opacity-50",
        )
        .disabled(args.refreshing)
        .on("click", args.onRefresh)
        .children(args.refreshing ? "Checking" : "Refresh"),
    ),
    h.nav.class("min-h-0 flex-1 overflow-y-auto px-3 pb-3").children(
      args.error && h.p.class("px-2 pb-2 font-mono text-(length:--ds-font-size-ui-2xs) leading-4 text-destructive").children(args.error),
      args.projects.length === 0 && !args.refreshing && args.error === null
        ? h.p
            .class("px-2 py-4 font-mono text-(length:--ds-font-size-ui-xs) text-muted-foreground")
            .children("No projects registered. Add one to registry.json, then refresh.")
        : h.ul
            .class("space-y-2")
            .children(
              args.projects.map((project) =>
                h.li
                  .key(project.id)
                  .attrs(placeAttrs("project", project.id))
                  .class(rowClass(project.id === args.selectedProjectId))
                  .children(ProjectRowParts(h, args, project)),
              ),
            ),
    ),
    h.footer.class("flex items-center justify-between border-t border-border px-4 py-3").children(
      h.span
        .attr("data-api-origin", "")
        .attr("title", "The Observatory API this page reads")
        .class("min-w-0 truncate font-mono text-(length:--ds-font-size-ui-2xs) uppercase tracking-[0.12em] text-muted-foreground")
        .children(apiLabel()),
      h.button
        .attr("type", "button")
        .on("click", args.onToggleTheme)
        .class(
          "flex h-(--ds-control-height-lg) items-center rounded-[2px] border border-border px-2 font-mono text-(length:--ds-font-size-ui-2xs) font-bold uppercase tracking-[0.08em] text-muted-foreground hover:text-foreground",
        )
        .children(args.theme === "dark" ? "Light" : "Dark"),
    ),
  );
