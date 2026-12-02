/**
 * LocalApp — the local mode shell: the project sidebar, the page header with
 * its page links, and the page of the route: the Action log (home), the kernel
 * Traces page of a project, or the engine Runs page.
 *
 * The registry is read on load, again every 15 s, and every second while a
 * project starts. Start and Stop write the project's managed state, then read
 * the registry again. The tab names the page.
 *
 * | Prop  | Type                         | Was (React prop)      |
 * |-------|------------------------------|-----------------------|
 * | route | the local route (router.ts)  | useRoute + localRoute |
 * | theme | Theme                        | theme                 |
 *
 * | Event                    | Was (React)       |
 * |--------------------------|-------------------|
 * | RequestedRoute { route } | navigate(route)   |
 * | ClickedTheme {}          | onToggleTheme()   |
 */
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Layer, Schema, Stream } from "effect";

import { fetchRegistryProjects, launchRegistryProject, stopRegistryProject, type RegistryProject } from "./api";
import {
  ProjectActionStateValue,
  ProjectSidebar,
  projectLifecycle,
  projectLifecycleBadgeClass,
} from "./components/ProjectSidebar";
import { LocalRouteValue, ManagedStatusValue, RegistryProjectValue, RouteValue, errorMessage } from "./domain";
import { RunsPage } from "./lazy";
import { WriteTabTitle } from "./mounts";
import { ActionsPage } from "./pages/ActionsPage";
import { TracesPage } from "./pages/TracesPage";
import { isPlainLinkPress, localPageTitle, routePath, type Route } from "./router";
import { Theme } from "./theme";
import { resolveTracesProject } from "./tracesProject";

const APP_NAME = "Observatory";

const LocalAppProps = Schema.Struct({ route: LocalRouteValue, theme: Theme });

const ProjectStatus = Schema.Literals(["loading", "ready", "error"]);

const LocalAppModel = Schema.Struct({
  status: ProjectStatus,
  projects: Schema.Array(RegistryProjectValue),
  /** Why the last registry read failed. */
  error: Schema.NullOr(Schema.String),
  actions: Schema.Record(Schema.String, ProjectActionStateValue),
  /** The name the Runs page gave the run it names (`engine/runId`). */
  runTitle: Schema.NullOr(Schema.Struct({ runKey: Schema.String, title: Schema.NullOr(Schema.String) })),
});
type LocalAppModel = typeof LocalAppModel.Type;

const ActionKind = Schema.Literals(["start", "stop"]);

export const LocalAppMessage = UiSchema.TaggedEnum({
  TickedRegistry: {},
  ClickedRefresh: {},
  SucceededReadProjects: { projects: Schema.Array(RegistryProjectValue) },
  FailedReadProjects: { message: Schema.String },
  ClickedProjectAction: { projectId: Schema.String, kind: ActionKind },
  SucceededProjectAction: { projectId: Schema.String, managed: ManagedStatusValue },
  FailedProjectAction: { projectId: Schema.String, kind: ActionKind, message: Schema.String },
  ClickedRoute: { route: RouteValue },
  ClickedTheme: {},
  NamedRunPage: { runKey: Schema.String, title: Schema.NullOr(Schema.String) },
});
type LocalAppMessage = typeof LocalAppMessage.Type;

export const LocalAppEvents = UiSchema.TaggedEnum({
  RequestedRoute: { route: RouteValue },
  ClickedTheme: {},
});

/** Reads the project registry. */
export class ReadProjects extends Command.Service<ReadProjects>()("observatory/ReadProjects", { args: {}, success: LocalAppMessage }) {
  static readonly layer = this.toLayer(() =>
    fetchRegistryProjects.pipe(
      Effect.match({
        onSuccess: (projects) => LocalAppMessage.SucceededReadProjects({ projects }),
        onFailure: (cause) => LocalAppMessage.FailedReadProjects({ message: errorMessage(cause, "Project registry unavailable.") }),
      }),
    ),
  );
}

/** Starts or stops a project through the API's launcher. */
export class RunProjectAction extends Command.Service<RunProjectAction>()("observatory/RunProjectAction", {
  args: { projectId: Schema.String, kind: ActionKind },
  success: LocalAppMessage,
}) {
  static readonly layer = this.toLayer(({ projectId, kind }) =>
    (kind === "start" ? launchRegistryProject(projectId) : stopRegistryProject(projectId)).pipe(
      Effect.match({
        onSuccess: (managed) => LocalAppMessage.SucceededProjectAction({ projectId, managed }),
        onFailure: (cause) => LocalAppMessage.FailedProjectAction({ projectId, kind, message: errorMessage(cause, "Project action failed.") }),
      }),
    ),
  );
}

const hasStartingProject = (model: LocalAppModel): boolean =>
  model.projects.some((project) => project.managed.state === "starting") ||
  Object.values(model.actions).some((action) => action.pending && action.kind === "start");

const withoutAction = (actions: LocalAppModel["actions"], projectId: string): LocalAppModel["actions"] => {
  const { [projectId]: _dropped, ...rest } = actions;
  return rest;
};

const pageLinkClass = (active: boolean) =>
  `flex h-(--ds-control-height-lg) items-center rounded-[2px] border px-2 font-mono text-(length:--ds-font-size-ui-2xs) font-bold uppercase tracking-[0.08em] transition-colors ${
    active ? "border-status-info-border bg-status-info-fill/20 text-status-info" : "border-border text-muted-foreground hover:text-foreground"
  }`;

type H = Html.H<LocalAppMessage>;

const PageLink = (h: H, { active, to, label }: { readonly active: boolean; readonly to: Route; readonly label: string }) =>
  h.a
    .attr("href", routePath(to))
    .attr("aria-current", active ? "page" : undefined)
    .on("click", (press) => (isPlainLinkPress(press) ? LocalAppMessage.ClickedRoute({ route: to }) : undefined), { preventDefault: true })
    .class(pageLinkClass(active))
    .children(label);

const CenteredMessage = (h: H, { text, tone = "muted" }: { readonly text: string; readonly tone?: "muted" | "error" }) =>
  h.div
    .class("flex h-full items-center justify-center rounded-[3px] border border-border bg-card p-6 font-mono")
    .children(
      h.p
        .class(tone === "error" ? "text-(length:--ds-font-size-ui-xs) text-destructive" : "text-(length:--ds-font-size-ui-xs) text-muted-foreground")
        .children(text),
    );

const LocalAppDef = Html.component({
  name: "LocalApp",
  props: LocalAppProps,
  model: LocalAppModel,
  message: LocalAppMessage,
  events: LocalAppEvents,
});

const runKeyOf = (run: { readonly engine: string; readonly runId: string }) => `${run.engine}/${run.runId}`;

export const LocalAppNoDeps = LocalAppDef.make({
  init: ($) => $.set({ status: "loading", projects: [], error: null, actions: {}, runTitle: null }).run(ReadProjects.make({})),
  update: {
    // A timed read is quiet: the sidebar keeps its state until the answer.
    TickedRegistry: ($) => $.run(ReadProjects.make({})),
    ClickedRefresh: ($) => $.evolve({ status: "loading" }).run(ReadProjects.make({})),
    SucceededReadProjects: ($, { projects }) => $.evolve({ status: "ready", projects, error: null }),
    FailedReadProjects: ($, { message }) => $.evolve({ status: "error", error: message }),
    ClickedProjectAction: ($, { projectId, kind }) =>
      $.evolve({ actions: (actions) => ({ ...actions, [projectId]: { kind, pending: true } }) }).run(RunProjectAction.make({ projectId, kind })),
    SucceededProjectAction: ($, { projectId, managed }) =>
      $.evolve({
        projects: (projects) => projects.map((project) => (project.id === projectId ? { ...project, managed } : project)),
        actions: (actions) => withoutAction(actions, projectId),
      }).run(ReadProjects.make({})),
    FailedProjectAction: ($, { projectId, kind, message }) =>
      $.evolve({ actions: (actions) => ({ ...actions, [projectId]: { kind, pending: false, error: message } }) }).run(ReadProjects.make({})),
    ClickedRoute: ($, { route }) => $.emit(LocalAppEvents.RequestedRoute({ route })),
    ClickedTheme: ($) => $.emit(LocalAppEvents.ClickedTheme()),
    NamedRunPage: ($, { runKey, title }) => $.evolve({ runTitle: { runKey, title } }),
  },
  subscriptions: ({ model }) => [
    Subscription.make("registry", Stream.tick("15 seconds").pipe(Stream.drop(1), Stream.map(() => LocalAppMessage.TickedRegistry()))),
    hasStartingProject(model) &&
      Subscription.make("starting", Stream.tick("1 second").pipe(Stream.drop(1), Stream.map(() => LocalAppMessage.TickedRegistry()))),
  ],
  view: (h, model) => {
    const route = h.props.route;
    const tracesProject =
      route.page === "traces" ? resolveTracesProject(model.projects, route.projectId, model.status === "loading") : null;
    const activeProject: RegistryProject | null = tracesProject?.kind === "project" ? tracesProject.project : null;
    const run = route.page === "runs" ? route.run : null;
    const runTitle = run !== null && model.runTitle?.runKey === runKeyOf(run) ? model.runTitle.title : null;
    // The tab names the page, as the server mode pages and the Runs page do.
    const pageTitle =
      route.page === "runs"
        ? (runTitle ?? (run ? "Workflow run" : "Engine runs"))
        : localPageTitle(route, activeProject?.name ?? (tracesProject?.kind === "not-found" ? tracesProject.projectId : null));
    const lifecycle = activeProject ? projectLifecycle(activeProject, model.actions[activeProject.id]) : null;

    const content =
      route.page === "actions"
        ? ActionsPage(h, { props: {} })
        : route.page === "runs"
          ? RunsPage(h, {
              props: { run: route.run },
              onEmit: (event) =>
                event._tag === "RequestedRun"
                  ? LocalAppMessage.ClickedRoute({ route: { page: "runs", run: event.run } })
                  : event._tag === "NamedPage"
                    ? LocalAppMessage.NamedRunPage({ runKey: event.runKey, title: event.title })
                    : LocalAppMessage.ClickedRoute({ route: event.route }),
            })
          : model.status === "error" && model.projects.length === 0
            ? CenteredMessage(h, { text: model.error ?? "Project registry unavailable.", tone: "error" })
            : tracesProject?.kind === "loading"
              ? CenteredMessage(h, { text: "Loading projects…" })
              : tracesProject?.kind === "not-found"
                ? CenteredMessage(h, { text: `Project not found: "${tracesProject.projectId}" is not in registry.json.`, tone: "error" })
                : activeProject === null
                  ? CenteredMessage(h, { text: "Add a project to registry.json, then refresh." })
                  : TracesPage(h, { key: activeProject.id, props: { project: activeProject } });

    return h.div
      .class("flex h-screen min-w-0 bg-background text-foreground")
      .onMount(WriteTabTitle({ title: pageTitle === null || pageTitle === APP_NAME ? APP_NAME : `${pageTitle} · ${APP_NAME}` }))
      .children(
        ProjectSidebar(h, {
          projects: model.projects,
          error: model.status === "error" ? model.error : null,
          selectedProjectId: activeProject?.id ?? null,
          actions: model.actions,
          theme: h.props.theme,
          refreshing: model.status === "loading",
          onOpenTraces: (projectId) => LocalAppMessage.ClickedRoute({ route: { page: "traces", projectId } }),
          onAction: (projectId, kind) => LocalAppMessage.ClickedProjectAction({ projectId, kind }),
          onToggleTheme: LocalAppMessage.ClickedTheme(),
          onRefresh: LocalAppMessage.ClickedRefresh(),
        }),
        h.main.class("flex min-h-0 min-w-0 flex-1 flex-col").children(
          h.header.class("flex h-16 shrink-0 items-center gap-3 border-b border-border px-5").children(
            h.div.class("min-w-0").children(
              h.p
                .class("font-mono text-(length:--ds-font-size-ui-2xs) font-bold uppercase tracking-[0.18em] text-muted-foreground")
                .children(
                  route.page === "traces" ? "Kernel traces" : route.page === "runs" ? "Workflow engine runs" : "Every MCP tool call on this machine",
                ),
              h.h2
                .class("truncate font-display text-[16px] font-bold")
                .children(
                  route.page === "traces"
                    ? (activeProject?.name ?? (tracesProject?.kind === "not-found" ? tracesProject.projectId : "No project selected"))
                    : route.page === "runs"
                      ? "Engine runs"
                      : "Action log",
                ),
            ),
            lifecycle !== null &&
              h.span
                .class(
                  `rounded-[2px] border px-1.5 py-0.5 font-mono text-(length:--ds-font-size-ui-2xs) font-bold uppercase tracking-[0.08em] ${projectLifecycleBadgeClass(lifecycle.tone)}`,
                )
                .children(lifecycle.label),
            h.nav
              .attr("aria-label", "Pages")
              .class("ml-auto flex items-center gap-1")
              .children(
                PageLink(h, { active: route.page === "actions", to: { page: "actions" }, label: "Action log" }),
                PageLink(h, { active: route.page === "traces", to: { page: "traces", projectId: model.projects[0]?.id ?? null }, label: "Traces" }),
                PageLink(h, { active: route.page === "runs", to: { page: "runs", run: null }, label: "Runs" }),
              ),
          ),
          h.div.class("min-h-0 flex-1 overflow-hidden p-4").children(content),
        ),
      );
  },
});

export const LocalApp = LocalAppNoDeps.pipe(Component.provide(Layer.mergeAll(ReadProjects.layer, RunProjectAction.layer)));
