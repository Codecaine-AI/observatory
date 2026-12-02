/**
 * App — picks the shell from the API mode, and owns the route and the theme
 * that both shells share.
 *
 * Server mode shows the sidebar shell of viewer-shell: Work, a Session tree,
 * Orphans, Unlinked calls and Workflows, which read the Session routes under
 * /api. A run opens the Runs page at /runs/:engine/:runId inside the same
 * shell, under the Workflows item, and links back to the Session that holds
 * the run. The Workflows tab lists every run, so the run list address `/runs`
 * becomes `/workflows`. Local mode shows the project sidebar and its home
 * page, the Action log (LocalApp).
 *
 * Until the mode is known, no shell renders, so neither one starts its reads.
 * A failed mode read, such as a 502 while a deploy restarts the API, reads the
 * mode again after 3 s, or at once on Retry.
 *
 * The route comes from the address bar: a link click pushes a history entry,
 * and Back and Forward arrive as ChangedHistory.
 */
import { SidebarShell, type RunTarget } from "@codecaine-ai/agent-kernel-viewer-shell/effect";
import { HostSlots } from "@codecaine-ai/agent-kernel-viewer-ui/effect";
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Context, Effect, Layer, Queue, Schema, Stream } from "effect";

import { ENGINE_RUNS_API_PREFIX, fetchObservatoryMode } from "./api";
import { ModeValue, RouteValue } from "./domain";
import { LocalApp, RunsPage } from "./lazy";
import { localRoute, readRoute, routePath, serverRoute, type Route } from "./router";
import { Theme, applyTheme } from "./theme";

/** The wait before the next read of the mode after a failed read. */
const MODE_RETRY = "3 seconds";

const AppProps = Schema.Struct({
  /** The route of the address bar when the page loaded (main.ts read it). */
  initialRoute: RouteValue,
  /** The stored theme. */
  initialTheme: Theme,
});

const AppModel = Schema.Struct({
  mode: Schema.NullOr(ModeValue),
  /** The last mode read failed: the retry panel shows. */
  failed: Schema.Boolean,
  /** A mode read is in flight: the 3 s wait starts only once it fails. */
  reading: Schema.Boolean,
  /** The number of the latest mode read: an older read's answer is dropped. */
  attempt: Schema.Number,
  theme: Theme,
  route: RouteValue,
  /** The name the open run gave its page, for the run it names (`engine/runId`). */
  runTitle: Schema.NullOr(Schema.Struct({ runKey: Schema.String, title: Schema.NullOr(Schema.String) })),
});
type AppModel = typeof AppModel.Type;

export const AppMessage = UiSchema.TaggedEnum({
  SucceededReadMode: { attempt: Schema.Number, mode: ModeValue },
  FailedReadMode: { attempt: Schema.Number },
  ClickedRetry: {},
  TickedModeRetry: { attempt: Schema.Number },
  ChangedHistory: { route: RouteValue },
  RequestedRoute: { route: RouteValue },
  ClickedTheme: {},
  NamedRunPage: { runKey: Schema.String, title: Schema.NullOr(Schema.String) },
});
type AppMessage = typeof AppMessage.Type;

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Reads the mode from GET /api/health. */
export class ReadMode extends Command.Service<ReadMode>()("observatory/ReadMode", {
  args: { attempt: Schema.Number },
  success: AppMessage,
  // Retry interrupts the read before it.
  mode: "switch",
}) {
  static readonly layer = this.toLayer(({ attempt }) =>
    fetchObservatoryMode.pipe(
      Effect.match({
        onSuccess: (mode) => AppMessage.SucceededReadMode({ attempt, mode }),
        onFailure: () => AppMessage.FailedReadMode({ attempt }),
      }),
    ),
  );
}

/** Writes the route to the address bar as a new history entry. */
export class PushAddress extends Command.Service<PushAddress>()("observatory/PushAddress", {
  args: { route: RouteValue },
}) {
  static readonly layer = this.toLayer(({ route }) =>
    Effect.sync(() => {
      // Each new address is a history entry, so on a Session page the back button walks the selection history.
      const path = routePath(route);
      if (path !== `${window.location.pathname}${window.location.search}`) window.history.pushState(null, "", path);
    }),
  );
}

/** Server mode: the run list address `/runs` becomes `/workflows`, with no new history entry. */
export class ReplaceRunsAddress extends Command.Service<ReplaceRunsAddress>()("observatory/ReplaceRunsAddress", { args: {} }) {
  static readonly layer = this.toLayer(() =>
    Effect.sync(() => window.history.replaceState(window.history.state, "", `${routePath({ page: "workflows" })}${window.location.hash}`)),
  );
}

/** Stores the theme and applies it to `<html>`. */
export class StoreTheme extends Command.Service<StoreTheme>()("observatory/StoreTheme", { args: { theme: Theme } }) {
  static readonly layer = this.toLayer(({ theme }) => Effect.sync(() => applyTheme(theme)));
}

/** Back and Forward: the route of the entry the browser moved to. */
class HistoryEvents extends Context.Service<HistoryEvents, { readonly moves: Stream.Stream<Route> }>()("observatory/HistoryEvents") {
  static readonly layer = Layer.sync(this, () => ({
    moves: Stream.callback<Route>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const moved = () => {
            const { pathname, search, hash } = window.location;
            const { route, clean } = readRoute(pathname, search);
            // A Work address with dropped values is replaced in place.
            if (clean !== null) window.history.replaceState(window.history.state, "", `${clean}${hash}`);
            Queue.offerUnsafe(queue, route);
          };
          window.addEventListener("popstate", moved);
          return moved;
        }),
        (moved) => Effect.sync(() => window.removeEventListener("popstate", moved)),
      ),
    ),
  }));
}

// ---------------------------------------------------------------------------
// The component
// ---------------------------------------------------------------------------

const AppDef = Html.component({
  name: "App",
  props: AppProps,
  model: AppModel,
  message: AppMessage,
});

type H = Html.H<AppMessage>;

const isAllRuns = (route: Route) => route.page === "runs" && route.run === null;
const runKeyOf = (run: RunTarget) => `${run.engine}/${run.runId}`;
const runRoute = (run: RunTarget): Route => ({ page: "runs", run });

const ICON_ATTRS: Record<string, string> = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "1.75",
  "stroke-linecap": "round",
  "stroke-linejoin": "round",
};

const SunIcon = (h: H) =>
  h.svg
    .attrs(ICON_ATTRS)
    .children(
      h.circle.attr("cx", "12").attr("cy", "12").attr("r", "4"),
      h.path.attr("d", "M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"),
    );

const MoonIcon = (h: H) => h.svg.attrs(ICON_ATTRS).children(h.path.attr("d", "M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z"));

/** The theme switch at the foot of the sidebar, as a nav row: the icon shows the theme it switches to. */
const themeButton = (h: H, theme: Theme) => {
  const next = theme === "dark" ? "light" : "dark";
  return h.button
    .attr("type", "button")
    .class("ds-nav-item w-full")
    .attr("data-theme-toggle", "")
    .attr("title", `Switch to the ${next} theme`)
    .attr("aria-label", `Switch to the ${next} theme`)
    .on("click", AppMessage.ClickedTheme())
    .children(
      h.span.class("ds-nav-icon").attr("aria-hidden", "true").children(next === "light" ? SunIcon(h) : MoonIcon(h)),
      h.span.class("ds-nav-label").children(next === "light" ? "Light mode" : "Dark mode"),
    );
};

const retryButtonClass =
  "flex h-(--ds-control-height-lg) items-center rounded-[2px] border border-border bg-card px-3 font-mono text-(length:--ds-font-size-ui-2xs) font-bold uppercase tracking-[0.08em] text-muted-foreground hover:text-foreground";

/** The server mode shell: the viewer-shell sidebar shell, with the Runs page as its host page under Workflows. */
const serverView = (h: H, model: AppModel) => {
  const page = serverRoute(model.route);
  const run = page.page === "runs" ? page.run : null;
  const runTitle = run !== null && model.runTitle?.runKey === runKeyOf(run) ? model.runTitle.title : null;
  return h.div.class("h-full overflow-y-auto").children(
    SidebarShell(h, {
      props: {
        route: page.page === "runs" ? { page: "workflows" } : page,
        routeHref: routePath,
        handlesNavigate: true,
        runHref: (target: RunTarget) => routePath(runRoute(target)),
        handlesOpenRun: true,
        apiBase: ENGINE_RUNS_API_PREFIX,
        appName: "Traces",
        storageKey: "observatory.sidebar",
        hasFooter: true,
        slotted: true,
        pageTitle: runTitle,
        ...(run === null ? {} : { hostPage: { item: "workflows" as const, title: "Workflow run", fill: true } }),
      },
      onEmit: (event) =>
        event._tag === "RequestedRoute"
          ? AppMessage.RequestedRoute({ route: event.route })
          : AppMessage.RequestedRoute({ route: runRoute(event.run) }),
      slots: {
        footer: themeButton(h, model.theme),
        hostPage:
          run === null
            ? []
            : h.div
                .class("flex min-h-0 flex-1 flex-col p-4")
                .attr("data-trace-shell", "run")
                .children(
                  RunsPage(h, {
                    props: { run, sessionLinks: true },
                    onEmit: (event) =>
                      event._tag === "RequestedRun"
                        ? AppMessage.RequestedRoute({ route: event.run === null ? { page: "workflows" } : runRoute(event.run) })
                        : event._tag === "NamedPage"
                          ? AppMessage.NamedRunPage({ runKey: event.runKey, title: event.title })
                          : AppMessage.RequestedRoute({ route: event.route }),
                  }),
                ),
      },
    }),
  );
};

/** Server mode writes `/workflows` in place of the run list address `/runs`. */
const addressFixes = (next: AppModel) => (next.mode === "server" && isAllRuns(next.route) ? [ReplaceRunsAddress.make({})] : []);

export const AppNoDeps = AppDef.make({
  init: ($) =>
    $.set({ mode: null, failed: false, reading: true, attempt: 0, theme: $.props.initialTheme, route: $.props.initialRoute, runTitle: null }).run(
      StoreTheme.make({ theme: $.props.initialTheme }),
      ReadMode.make({ attempt: 0 }),
    ),
  update: {
    SucceededReadMode: ($, { attempt, mode }) =>
      {
      if (attempt !== $.model.attempt) return $.model;
      const next: AppModel = { ...$.model, mode, failed: false, reading: false };
      return $.set(next).run(...addressFixes(next));
    },
    FailedReadMode: ($, { attempt }) => (attempt !== $.model.attempt ? $.model : $.evolve({ failed: true, reading: false })),
    ClickedRetry: ($) => {
      const attempt = $.model.attempt + 1;
      return $.evolve({ attempt, reading: true }).run(ReadMode.make({ attempt }));
    },
    TickedModeRetry: ($, { attempt }) => {
      if (attempt !== $.model.attempt || $.model.mode !== null) return $.model;
      const next = attempt + 1;
      return $.evolve({ attempt: next, reading: true }).run(ReadMode.make({ attempt: next }));
    },
    ChangedHistory: ($, { route }) => {
      const next: AppModel = { ...$.model, route };
      return $.set(next).run(...addressFixes(next));
    },
    RequestedRoute: ($, { route }) => {
      const next: AppModel = { ...$.model, route };
      return $.set(next).run(PushAddress.make({ route }), ...addressFixes(next));
    },
    ClickedTheme: ($) => {
      const theme = $.model.theme === "dark" ? "light" : "dark";
      return $.evolve({ theme }).run(StoreTheme.make({ theme }));
    },
    NamedRunPage: ($, { runKey, title }) => $.evolve({ runTitle: { runKey, title } }),
  },
  subscriptions: ({ model }) => [
    Subscription.make(
      "history",
      Stream.unwrap(
        Effect.gen(function* () {
          const history = yield* HistoryEvents;
          return history.moves;
        }),
      ).pipe(Stream.map((route) => AppMessage.ChangedHistory({ route }))),
    ),
    // Named by the attempt, so Retry drops the wait of the attempt before it.
    model.mode === null &&
      model.failed &&
      !model.reading &&
      Subscription.make(
        `mode-retry-${model.attempt}`,
        Stream.fromEffect(Effect.sleep(MODE_RETRY)).pipe(Stream.map(() => AppMessage.TickedModeRetry({ attempt: model.attempt }))),
      ),
  ],
  view: (h, model) => {
    if (model.mode === null) {
      if (!model.failed) return h.div.class("h-full bg-background").attr("aria-busy", "true");
      return h.div
        .class("flex h-full flex-col items-center justify-center gap-3 bg-background font-mono text-(length:--ds-font-size-ui-xs) text-muted-foreground")
        .children(
          h.p.attr("role", "alert").children("The Observatory API did not answer. Trying again."),
          h.button.attr("type", "button").class(retryButtonClass).on("click", AppMessage.ClickedRetry()).children("Retry"),
        );
    }
    if (model.mode === "server") return serverView(h, model);
    return LocalApp(h, {
      props: { route: localRoute(model.route), theme: model.theme },
      onEmit: (event) => (event._tag === "RequestedRoute" ? AppMessage.RequestedRoute({ route: event.route }) : AppMessage.ClickedTheme()),
    });
  },
});

export const App = AppNoDeps.pipe(
  // HostSlots.none: the viewer views draw their React host slots empty, as this app fills their Effect UI slots.
  Component.provide(Layer.mergeAll(ReadMode.layer, PushAddress.layer, ReplaceRunsAddress.layer, StoreTheme.layer, HistoryEvents.layer, HostSlots.none)),
);
