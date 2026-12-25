import { expect, it } from "@effect/vitest";

import type { RegistryProject } from "../api";
import { viewMarkup } from "../testing/markup";
import { ProjectSidebar } from "./ProjectSidebar";

it("the sidebar reports an empty registry only after a successful read", async () => {
  const renderRegistry = (refreshing: boolean, error: string | null) =>
    viewMarkup((h) =>
      ProjectSidebar(h, {
        projects: [],
        refreshing,
        error,
        selectedProjectId: null,
        actions: {},
        theme: "dark",
        onRefresh: null,
        onToggleTheme: null,
        onOpenTraces: () => null,
        onAction: () => null,
      }),
    );

  const loading = await renderRegistry(true, null);
  const failed = await renderRegistry(false, "Registry unavailable");
  const ready = await renderRegistry(false, null);

  expect(loading).toContain("Checking");
  expect(failed).toContain("Registry unavailable");
  const emptyNotice = "No projects registered";
  expect({
    loading: loading.includes(emptyNotice),
    failed: failed.includes(emptyNotice),
    ready: ready.includes(emptyNotice),
  }).toEqual({ loading: false, failed: false, ready: true });
});

it("the row shows the command that kills the whole group, only for a pid that leads it", async () => {
  const row = (managed: RegistryProject["managed"]) =>
    viewMarkup((h) =>
      ProjectSidebar(h, {
        projects: [{ id: "harness", name: "Harness", live: true, writable: false, extensionPackage: null, launchable: true, managed }],
        refreshing: false,
        error: null,
        selectedProjectId: null,
        actions: {},
        theme: "dark",
        onRefresh: null,
        onToggleTheme: null,
        onOpenTraces: () => null,
        onAction: () => null,
      }),
    );

  const text = (html: string) => html.replace(/<[^>]+>/g, "");
  expect(text(await row({ state: "running", pid: 4242, leadsGroup: true }))).toContain("pid 4242 · kill -9 -- -4242");
  for (const managed of [
    { state: "running", pid: 4242 },
    { state: "failed", pid: 4242 },
    { state: "running", leadsGroup: true },
    { state: "idle" },
    // These would reach every process, or the group of the shell itself.
    { state: "running", pid: 1, leadsGroup: true },
    { state: "running", pid: 0, leadsGroup: true },
    { state: "running", pid: -4242, leadsGroup: true },
    { state: "running", pid: 1.5, leadsGroup: true },
    // More than any system gives out. Some kill commands cut it to 32 bits, which makes it -1.
    { state: "running", pid: 4_294_967_297, leadsGroup: true },
  ] as const) {
    expect(await row(managed)).not.toContain("kill");
  }
});
