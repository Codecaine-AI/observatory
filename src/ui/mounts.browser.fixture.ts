/** A heading with WriteTabTitle, a Rename button that changes its title and a Remove button that drops it. */
import { UiSchema } from "@effect/ui";
import { BrowserHost, Html } from "@effect/ui/html";
import { Effect, Layer, Schema } from "effect";

import { WriteTabTitle } from "./mounts";

const Message = UiSchema.TaggedEnum({ ClickedRename: {}, ClickedRemove: {} });

const Host = Html.component({
  name: "TabTitleHost",
  props: Schema.Struct({}),
  model: Schema.Struct({ title: Schema.String, shown: Schema.Boolean }),
  message: Message,
}).make({
  init: () => ({ title: "Action log · Observatory", shown: true }),
  update: {
    ClickedRename: ($) => $.evolve({ title: "Engine runs · Observatory" }),
    ClickedRemove: ($) => $.evolve({ shown: false }),
  },
  view: (h, model) =>
    h.div.children(
      model.shown ? h.h1.onMount(WriteTabTitle({ title: model.title })).children(model.title) : null,
      h.button.attr("type", "button").on("click", Message.ClickedRename()).children("Rename"),
      h.button.attr("type", "button").on("click", Message.ClickedRemove()).children("Remove"),
    ),
});

export default (root: HTMLElement) => {
  Layer.launch(BrowserHost.mount(Host, {}, root)).pipe(Effect.runFork);
};
