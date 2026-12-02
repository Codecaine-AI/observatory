/**
 * The theme on `<html data-theme>`: dark unless the viewer chose light. Both
 * shells share it. The choice is stored in localStorage; blocked storage keeps
 * it for this page only.
 */
import { Schema } from "effect";

export const Theme = Schema.Literals(["light", "dark"]);
export type Theme = typeof Theme.Type;

const THEME_STORAGE_KEY = "observatory.theme";

/** The stored theme, else dark. */
export function loadTheme(): Theme {
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

/** Stores the theme and applies it to the document. */
export function applyTheme(theme: Theme): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // A blocked storage keeps the theme for this page only.
  }
  document.documentElement.dataset["theme"] = theme;
  document.documentElement.style.colorScheme = theme;
}
