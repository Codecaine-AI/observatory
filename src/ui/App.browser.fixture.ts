/**
 * The whole App in server mode over an in-page read API, with counters on
 * the window and document listeners and the timers, so the check can mount,
 * navigate, then unmount and see what is left. `window.observatoryCheck`
 * holds `unmount()` and `counts()`.
 */
import { BrowserHost } from "@effect/ui/html";
import { Effect, Fiber, Layer } from "effect";

import { App } from "./App";
import { readRoute } from "./router";

const SESSION = {
  id: "ses_0FIXTURE000000000000000001",
  title: "Tree Reader Initial Setup",
  phase: "done",
  statusGroup: "done",
  threadCount: 1,
  conversationCount: 1,
  callCount: 1,
  tokens: null,
  harnessMix: [],
  startedAt: null,
  lastActiveAt: "2026-11-14T05:29:18.000Z",
};
const ANSWERS: Record<string, unknown> = {
  "/api/health": { status: "ok", mode: "server", projects: 0 },
  "/api/status": { queriedAt: "2026-11-18T23:26:54.000Z", gatewayCallAt: null, workflowRunAt: null, sessionRecordAt: null, machines: [] },
  "/api/sessions": { sessions: [SESSION], machines: [{ machine: "command-center", sessions: 1 }] },
  "/api/workflows": { runCount: 0, statusCounts: [], startedByCount: 0, runsPerGroup: 14, groups: [] },
};

const listeners = new Map<string, number>();
const track = (target: EventTarget, name: string) => {
  const add = target.addEventListener.bind(target);
  const remove = target.removeEventListener.bind(target);
  target.addEventListener = (type: string, ...rest: Array<never>) => {
    listeners.set(`${name}:${type}`, (listeners.get(`${name}:${type}`) ?? 0) + 1);
    return add(type, ...(rest as [never]));
  };
  target.removeEventListener = (type: string, ...rest: Array<never>) => {
    listeners.set(`${name}:${type}`, (listeners.get(`${name}:${type}`) ?? 0) - 1);
    return remove(type, ...(rest as [never]));
  };
};

const timers = new Set<number>();
const setTimer = window.setTimeout.bind(window);
const clearTimer = window.clearTimeout.bind(window);
window.setTimeout = ((handler: () => void, ms?: number) => {
  const id = setTimer(() => {
    timers.delete(id);
    handler();
  }, ms);
  timers.add(id);
  return id;
}) as typeof window.setTimeout;
window.clearTimeout = ((id?: number) => {
  if (id !== undefined) timers.delete(id);
  clearTimer(id);
}) as typeof window.clearTimeout;

export default (root: HTMLElement) => {
  window.history.replaceState(null, "", "/work");
  const answer = (url: string) => (url in ANSWERS ? Response.json(ANSWERS[url]) : Response.json({ error: "no fixture" }, { status: 404 }));
  window.fetch = Object.assign(
    async (input: RequestInfo | URL) => answer(typeof input === "string" ? input : input instanceof URL ? `${input.pathname}${input.search}` : input.url),
    { preconnect: window.fetch.preconnect },
  );
  track(window, "window");
  track(document, "document");
  const fiber = Layer.launch(BrowserHost.mount(App, { initialRoute: readRoute("/work", "").route, initialTheme: "dark" }, root)).pipe(Effect.runFork);
  Object.assign(window, {
    observatoryCheck: {
      unmount: () => Effect.runPromise(Fiber.interrupt(fiber)),
      counts: () => ({
        listeners: Object.fromEntries([...listeners].filter(([, count]) => count !== 0)),
        timers: timers.size,
        nodes: root.childNodes.length,
      }),
    },
  });
};
