/**
 * The props a view passes to one child component, for a Scene test: a child
 * is a leaf in a scene, so its own view does not render, but its props are in
 * the parent's view.
 */
import type { View } from "@effect/ui";

const visit = (node: unknown, component: unknown): unknown => {
  if (node === null || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = visit(item, component);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const tagged = node as { readonly _tag?: string; readonly component?: unknown; readonly props?: unknown; readonly children?: unknown };
  if (tagged._tag === "Child" && tagged.component === component) return tagged.props;
  return tagged._tag === "Element" ? visit(tagged.children, component) : undefined;
};

/** The props of the first child of `component` in the view, or undefined. */
export const childProps = <P>(view: View.Node<unknown, unknown>, component: unknown): P | undefined => visit(view, component) as P | undefined;
