/**
 * The browser entry: reads the route of the address bar and the stored theme
 * once, applies the theme before the first paint, and mounts the App on
 * #root with platform Layers only (BrowserHost). The design system loads in
 * its order: tokens, the app shell layout, the agent-viewer host contract,
 * then the viewer and app sheets.
 */
import "@codecaine-ai/design-system/tokens.css";
// The app shell classes (ds-shell, ds-sidebar, ds-topbar) of the server mode sidebar shell.
import "@codecaine-ai/design-system/layout.css";
import "@codecaine-ai/design-system/host-contract.css";
import "@codecaine-ai/agent-kernel-viewer-ui/styles";
import "@codecaine-ai/agent-kernel-viewer-shell/styles";
import "./index.css";

import { BrowserHost } from "@effect/ui/html";
import { Effect, Layer } from "effect";

import { App } from "./App";
import { readAddress } from "./router";
import { applyTheme, loadTheme } from "./theme";

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root mount element.");

const initialTheme = loadTheme();
applyTheme(initialTheme);

// A lazy chunk that the browser keeps failing to load (an old deploy's chunk): load the page again.
window.addEventListener("vite:preloadError", () => window.location.reload());

Layer.launch(BrowserHost.mount(App, { initialRoute: readAddress(), initialTheme }, root)).pipe(Effect.runFork);
