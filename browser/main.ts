/**
 * The browser-check page. It loads the design system and the app's styles, then runs the fixture that
 * ?fixture= names: a `*.browser.fixture.ts` module under src/ui/, whose default export gets #root.
 */
import "@codecaine-ai/design-system/tokens.css";
import "@codecaine-ai/design-system/layout.css";
import "@codecaine-ai/design-system/host-contract.css";
import "@codecaine-ai/agent-kernel-viewer-ui/styles";
import "@codecaine-ai/agent-kernel-viewer-shell/styles";

const fixtures = import.meta.glob<{ default: (root: HTMLElement) => void | Promise<void> }>("../src/ui/**/*.browser.fixture.ts");
const name = new URL(window.location.href).searchParams.get("fixture") ?? "";
const load = fixtures[`../src/ui/${name}`];
const root = document.getElementById("root");
if (load === undefined || root === null) {
  document.body.dataset["fixtureError"] = `No fixture ${name}`;
} else {
  await (await load()).default(root);
  document.body.dataset["fixtureReady"] = "";
}
