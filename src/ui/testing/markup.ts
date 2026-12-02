/**
 * Static markup for tests, the Effect UI twin of react-dom/server's
 * renderToStaticMarkup: `viewMarkup((h) => View(h, args))` renders a view
 * function once on the server renderer, inside a component with no state, and
 * returns its HTML.
 */
import type { View } from "@effect/ui";
import { Html, HtmlServer } from "@effect/ui/html";
import { Effect, Layer, Schema } from "effect";

const render = <R>(component: unknown, props: unknown, layer: Layer.Layer<R>): Promise<string> =>
	Effect.runPromise(
		(HtmlServer.renderToHtml(component as never, props as never) as Effect.Effect<{ readonly html: string }, never, R>).pipe(
			// The renderer's hydration markers are comments; static markup has none.
			Effect.map((rendered) => rendered.html.replace(/<!--[\s\S]*?-->/g, "")),
			Effect.provide(layer),
		),
	);

const ViewHost = Html.component({
	name: "ViewHost",
	props: Schema.Struct({ view: Schema.declare((u: unknown): u is (h: Html.H<never>) => View.Input<never> => typeof u === "function") }),
	model: Schema.Null,
	message: Schema.Never,
}).make({
	init: () => null,
	update: {},
	view: (h) => h.div.attr("data-view-host", "").children(h.props.view(h)),
});

/** The HTML of a view function, without the wrapper element `markupOf` adds around it. */
export const viewMarkup = async <M>(view: (h: Html.H<M>) => View.Input<M>): Promise<string> => {
	// The thunk runs once, on the server renderer: no handler it adds ever runs, so its message type does not matter.
	const html = await render(ViewHost, { view: view as unknown as (h: Html.H<never>) => View.Input<never> }, Layer.empty);
	return html.replace(/^<div data-view-host(="")?>/, "").replace(/<\/div>$/, "");
};
