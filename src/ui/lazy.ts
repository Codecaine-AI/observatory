/**
 * The parts of the app that load from a chunk of their own (Neon 06): the
 * local mode shell, which the live server never shows, and the Runs page,
 * which only a run address opens. The `import()` is the only reference to
 * each module, so the entry chunk holds the server mode shell alone.
 */
import { Component } from "@effect/ui";

export const LocalApp = Component.lazy("LocalApp", () => import("./LocalApp").then((module) => module.LocalApp));

export const RunsPage = Component.lazy("RunsPage", () => import("./pages/RunsPage").then((module) => module.RunsPage));
