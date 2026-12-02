import { expect, it } from "@effect/vitest";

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
