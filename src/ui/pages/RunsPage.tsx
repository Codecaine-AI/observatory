import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  reviveEngineRun,
  type EngineRunListResponse,
} from "@codecaine-ai/agent-kernel-viewer-read-service/wire";
import {
  KernelTraceWorkspace,
  usePageTitle,
  type TraceWorkspaceRow,
} from "@codecaine-ai/agent-kernel-viewer-shell";
import { UtcTime, formatDetailTime, formatLocalTime } from "@codecaine-ai/agent-kernel-viewer-ui";

import {
  ARCHON_HOME_KERNEL_PREFIX,
  ENGINE_RUNS_API_PREFIX,
  fetchEngineRun,
  fetchEngineRuns,
} from "../api";
import { useRefreshTick } from "../useRefreshTick";

export interface EngineRunRef {
  engine: string;
  runId: string;
}

interface RunsPageProps {
  /** The open run, from the route; null shows the list. */
  run: EngineRunRef | null;
  onOpen: (run: EngineRunRef | null) => void;
  /** More of the open run's header, such as a link to its Session in server mode. */
  detailExtras?: (run: EngineRunRef) => ReactNode;
}

type ListState =
  | { status: "loading"; runs: EngineRunSummary[] }
  | { status: "ready"; runs: EngineRunSummary[] }
  | { status: "error"; runs: EngineRunSummary[]; message: string };

type RunState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; run: EngineRunSummary; spans: TraceSpan[] }
  | { status: "error"; message: string };

type EngineRunSummary = EngineRunListResponse["engine_runs"][number];
type TraceSpan = ReturnType<typeof reviveEngineRun>["spans"][number];

/** How often the list and the open run are read again. */
const REFRESH_MS = 30_000;

// Allow the server's 130-second ClickHouse request deadline plus response time.
const RUN_DETAIL_TIMEOUT_MS = 150_000;

const rowId = (run: EngineRunRef): string => `${run.engine}/${run.runId}`;

/**
 * The engine runs of the Archon home, newest first, and one run as a tree
 * with the detail panel: the same workspace as the kernel Traces page.
 */
export function RunsPage({ run, onOpen, detailExtras }: RunsPageProps) {
  const [listState, setListState] = useState<ListState>({ status: "loading", runs: [] });
  const [runState, setRunState] = useState<RunState>({ status: "idle" });
  // A run keeps changing after it starts: its status, and gateway rows that
  // arrive minutes after their calls. Both reads repeat quietly.
  const tick = useRefreshTick(REFRESH_MS);

  useEffect(() => {
    const controller = new AbortController();
    const quiet = tick > 0;
    void fetchEngineRuns(controller.signal)
      .then((body) => {
        if (!Array.isArray(body.engine_runs)) {
          throw new Error("The engine run API returned an invalid run list.");
        }
        setListState({ status: "ready", runs: body.engine_runs });
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        const message = errorMessage(cause, "Engine runs unavailable.");
        // A failed re-read keeps the last list on screen.
        setListState((current) => ({ status: "error", runs: quiet ? current.runs : [], message }));
      });
    return () => controller.abort();
  }, [tick]);

  const engine = run?.engine ?? null;
  const runId = run?.runId ?? null;
  useEffect(() => {
    if (!engine || !runId) {
      setRunState({ status: "idle" });
      return;
    }

    // Keep at most one read in flight for this selection.
    let pending: AbortController | null = null;
    let shown = false;
    const refresh = async () => {
      if (pending) return;
      const controller = new AbortController();
      pending = controller;
      const timeout = setTimeout(() => {
        controller.abort(new Error("Engine run read timed out."));
      }, RUN_DETAIL_TIMEOUT_MS);
      if (!shown) setRunState({ status: "loading" });
      try {
        const body = await fetchEngineRun(engine, runId, controller.signal);
        controller.signal.throwIfAborted();
        const revived = reviveEngineRun(body);
        shown = true;
        setRunState({ status: "ready", run: revived.run, spans: revived.spans });
      } catch (cause) {
        if (pending === controller && !shown) {
          const message = errorMessage(controller.signal.reason ?? cause, "Engine run unavailable.");
          setRunState({ status: "error", message });
        }
      } finally {
        clearTimeout(timeout);
        pending = null;
      }
    };
    void refresh();
    const interval = window.setInterval(refresh, REFRESH_MS);
    return () => {
      window.clearInterval(interval);
      const controller = pending;
      pending = null;
      controller?.abort();
    };
  }, [engine, runId]);

  const rows = useMemo<TraceWorkspaceRow[]>(
    () =>
      listState.runs.map((summary) => ({
        id: rowId(summary),
        title: summary.workflowName ?? summary.runId,
        subtitle: runSubtitle(summary),
        subtitleTitle: summary.startedAt ? formatLocalTime(summary.startedAt) : undefined,
        status: summary.status ?? "unknown",
        badge: summary.engine,
      })),
    [listState.runs],
  );

  const detail =
    runState.status === "ready"
      ? {
          id: rowId(runState.run),
          title: runState.run.workflowName ?? runState.run.runId,
          status: runState.run.status ?? "unknown",
          subtitle: runSubtitle(runState.run),
        }
      : null;

  // The heading and the tab title name the open run, else the list.
  usePageTitle(detail?.title ?? (run ? "Workflow run" : "Engine runs"), "Observatory");
  const shown = runState.status === "ready" ? runState.run : null;
  const headerExtras = shown ? (
    <span className="flex min-w-0 items-center gap-3">
      {detailExtras && run ? detailExtras(run) : null}
      {shown.startedAt ? (
        <span data-run-started="" className="whitespace-nowrap font-mono text-(length:--ds-font-size-ui-xs) text-muted-foreground">
          started <UtcTime iso={shown.startedAt} withSeconds /> UTC
        </span>
      ) : null}
    </span>
  ) : undefined;

  const errorText =
    listState.status === "error"
      ? listState.message
      : runState.status === "error"
        ? runState.message
        : null;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {errorText ? (
        <div className="mb-3 shrink-0 rounded-[var(--ds-radius-base)] border border-destructive/40 bg-destructive/10 px-3 py-2 font-mono text-(length:--ds-font-size-ui-xs) text-destructive">
          {errorText}
        </div>
      ) : null}
      <KernelTraceWorkspace
        rows={rows}
        selectedRowId={run ? rowId(run) : null}
        detail={detail}
        spans={runState.status === "ready" ? runState.spans : []}
        loading={listState.status === "loading" || runState.status === "loading"}
        onSelect={(id) => {
          const summary = listState.runs.find((candidate) => rowId(candidate) === id);
          if (summary) onOpen({ engine: summary.engine, runId: summary.runId });
        }}
        onBack={() => onOpen(null)}
        apiBase={ARCHON_HOME_KERNEL_PREFIX}
        engineApiBase={ENGINE_RUNS_API_PREFIX}
        detailHeaderExtras={headerExtras}
        labels={{
          listTitle: "Engine runs",
          countNoun: "run",
          rowColumnLabel: "Run",
          backLabel: "All runs",
          emptyList: "No engine runs found.",
          loadingTrace: "Loading engine run...",
        }}
      />
    </div>
  );
}

/**
 * `run c5993f42 · 2026-11-17 11:53:37 UTC`: the short run id and the start
 * time in UTC, in both modes. The row's hover title gives the local time.
 */
export function runSubtitle(run: Pick<EngineRunSummary, "runId" | "startedAt">): string {
  const pieces = [`run ${run.runId.slice(0, 8)}`];
  if (run.startedAt) pieces.push(formatDetailTime(run.startedAt));
  return pieces.join(" · ");
}

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}
