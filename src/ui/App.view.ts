// generated from src/ui/App.tsx@c1d196a1e6bc23b96147ddf7d1ed1c2e05efac2fd1fd272d7b256224d242ec5b
// Rules V-VIEW, V-ATTR, V-EVENT, V-CHILD and V-LIST. Do not edit: fix the rule instead.

import type { Html } from "@effect/ui/html"

// TODO(port:V-EVENT) PageLink: a handler with more than one statement needs an update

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

export const CenteredMessage = <M>(h: Html.H<M>, {
  children,
  tone = "muted",
}: {
  children: string;
  tone?: "muted" | "error";
}) => {
  return (
    h.div.class("flex h-full items-center justify-center rounded-[3px] border border-border bg-card p-6 font-mono").children(h.p.class(viewAttr(tone === "error" ? "text-(length:--ds-font-size-ui-xs) text-destructive" : "text-(length:--ds-font-size-ui-xs) text-muted-foreground")).children(viewChild(children)))
  );
}
