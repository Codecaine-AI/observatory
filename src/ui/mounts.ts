/**
 * The work of the app that needs a host node, as Mounts.
 *
 *   WriteTabTitle  local mode: the browser tab title names the page while the
 *                  shell lives. (Server mode's sidebar shell writes its own.)
 */
import { Component, Mount } from "@effect/ui";
import { Effect, Schema, Stream } from "effect";

/** Keeps the browser tab title on `title` while the element lives. */
export const WriteTabTitle = Mount.make("WriteTabTitle", { args: { title: Schema.String } }, (node: HTMLElement, _first, changes) =>
  Stream.runForEach(changes, ({ title }) =>
    Effect.sync(() => {
      node.ownerDocument.title = title;
    }),
  ).pipe(Effect.as(Component.noop)),
);
