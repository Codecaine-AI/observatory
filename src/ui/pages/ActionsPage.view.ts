// generated from src/ui/pages/ActionsPage.tsx@ea5dbafb5e8ffd32164812365deed027a2e502c091e6a8592b6afead8cb4a3a1
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"

// A React child as an Effect UI child: a number is text, a boolean renders nothing, and nested lists are flattened.
type ViewFlat<T> = T extends ReadonlyArray<infer U> ? ViewFlat<U> : T
type ViewChild<T> = T extends number ? string : T extends boolean ? undefined : T extends ReadonlyArray<infer U> ? Array<ViewFlat<ViewChild<U>>> : T
const viewChild = <T>(value: T): ViewChild<T> =>
  (Array.isArray(value)
    ? value.flat(Infinity).map(viewChild)
    : typeof value === "number"
    ? String(value)
    : typeof value === "boolean"
    ? undefined
    : value) as ViewChild<T>

// A React attribute value: null, undefined and booleans leave the attribute out.
const viewAttr = (value: unknown): string | undefined =>
  value === null || value === undefined || typeof value === "boolean" ? undefined : String(value)

export const FilterLink = <M>(h: Html.H<M>, { label, onClick }: { label: string; onClick: () => M }) => {
  return (
    h.button.attr("type", "button").attr("title", viewAttr(`Filter by ${label}`)).on("click", onClick).class("min-h-8 max-w-full truncate text-left hover:text-status-info hover:underline").children(viewChild(label))
  );
}

export const PanelMessage = <M>(h: Html.H<M>, {
  children,
  tone = "muted",
}: {
  children: View.Input<M>;
  tone?: "muted" | "error";
}) => {
  return (
    h.div.class("flex flex-1 items-center justify-center p-6 font-mono").children(h.p.class(`text-(length:--ds-font-size-ui-xs) ${tone === "error" ? "text-destructive" : "text-muted-foreground"}`).children(viewChild(children)))
  );
}
