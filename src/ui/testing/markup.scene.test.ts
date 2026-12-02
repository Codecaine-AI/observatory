import { describe, expect, it } from "@effect/vitest";

import { viewMarkup } from "./markup";

describe("viewMarkup", () => {
	it("renders a view function inside its host component, with no host element and no hydration comments", async () => {
		expect(await viewMarkup((h) => h.p.attr("data-quiet", "").children("Hello"))).toBe("<p data-quiet>Hello</p>");
		expect(await viewMarkup((h) => [h.span("a"), h.span("b")])).toBe("<span>a</span><span>b</span>");
	});
});
