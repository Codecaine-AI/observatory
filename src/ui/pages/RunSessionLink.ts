/**
 * RunSessionLink — server mode: the link from a run to the Session that holds
 * it, with the run node selected. Nothing shows while the read is on its way,
 * or when no Session holds the run. RunsPage reads the answer (its
 * `runSession` query); this view draws it.
 *
 * | Arg    | Type                              | Was (React)                       |
 * |--------|-----------------------------------|-----------------------------------|
 * | answer | ResourceState<RunSessionAnswer>   | useJsonResource(runSession path)  |
 * | onOpen | (route) => M                      | navigate(target) on a plain click |
 */
import type { RunSessionAnswer } from "@codecaine-ai/agent-kernel-viewer-core";
import { SESSION_READ_PATHS } from "@codecaine-ai/agent-kernel-viewer-core";
import type { RunTarget } from "@codecaine-ai/agent-kernel-viewer-shell/effect";
import type { ResourceState } from "@codecaine-ai/agent-kernel-viewer-ui/effect";
import type { Html } from "@effect/ui/html";

import { ENGINE_RUNS_API_PREFIX } from "../api";
import { isPlainLinkPress, routePath, type Route } from "../router";

/** The Session page of a run, with its run node selected, or null when no Session holds the run. */
export function runSessionRoute(answer: RunSessionAnswer): Extract<Route, { page: "session" }> | null {
  return answer.session === null ? null : { page: "session", sessionId: answer.session.id, node: answer.node };
}

/** The read API address of the Session that holds a run. */
export const runSessionUrl = (run: RunTarget): string => `${ENGINE_RUNS_API_PREFIX}${SESSION_READ_PATHS.runSession(run.engine, run.runId)}`;

export const RunSessionLink = <M>(
  h: Html.H<M>,
  { answer, onOpen }: { readonly answer: ResourceState<RunSessionAnswer>; readonly onOpen: (route: Route) => M },
) => {
  if (answer.phase !== "loaded") return null;
  const target = runSessionRoute(answer.data);
  const session = answer.data.session;
  if (target === null || session === null) return null;
  return h.a
    .attr("href", routePath(target))
    .attr("data-run-session-link", session.id)
    .attr("title", `Open the Session ${session.title}, with this run selected`)
    .class("ds-shell-button min-w-0 no-underline")
    .on("click", (press) => (isPlainLinkPress(press) ? onOpen(target) : undefined), { preventDefault: true })
    .children(h.span.attr("aria-hidden", "true").children("‹"), h.span.class("min-w-0 truncate").children(`Session: ${session.title}`));
};
