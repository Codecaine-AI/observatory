import { expect, it } from "@effect/vitest"
import { renderToStaticMarkup } from "react-dom/server";

import { ProjectSidebar } from "../src/ui/components/ProjectSidebar";

it("the sidebar reports an empty registry only after a successful read", () => {
  const noop = () => {};
  function renderRegistry(refreshing: boolean, error: string | null) {
    return renderToStaticMarkup(
      <ProjectSidebar
        projects={[]}
        refreshing={refreshing}
        error={error}
        selectedProjectId={null}
        actions={{}}
        theme="dark"
        onRefresh={noop}
        onToggleTheme={noop}
        onOpenTraces={noop}
        onStart={noop}
        onStop={noop}
      />,
    );
  }

  const loading = renderRegistry(true, null);
  const failed = renderRegistry(false, "Registry unavailable");
  const ready = renderRegistry(false, null);

  expect(loading).toContain("Checking");
  expect(failed).toContain("Registry unavailable");
  const emptyNotice = "No projects registered";
  expect({
    loading: loading.includes(emptyNotice),
    failed: failed.includes(emptyNotice),
    ready: ready.includes(emptyNotice),
  }).toEqual({ loading: false, failed: false, ready: true });
});
