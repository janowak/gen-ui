import { createElement, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { z } from "zod";
import type { ComponentDefinition } from "./define.js";
import { definePart, type PartContext, type PartDefinition } from "./part.js";
import { pageViewStore, setterOf, valueOf, type SetState, type StateInfo } from "./state.js";

/**
 * `useState` kept per render: a re-rendered message comes back as the user left it. Where it's
 * kept (host state, localStorage, memory) and under which render id is worked out underneath, by
 * the store the view attached to its `App` (`mount` from `@app-mcp/kit`, or `pageViewStore().attach`).
 * `key` tells several states in one view apart. Like useState, `initial` is read once.
 *
 * For a whole-page component. In a part, use `ctx.useState`, which keeps each part's state apart.
 */
export function useViewState<T>(initial: T | (() => T), key = "state"): [T, SetState<T>, StateInfo] {
  const store = pageViewStore();
  useSyncExternalStore(store.subscribe, () => store.version);
  const first = useRef<{ value: T }>(undefined);
  const initialRef = useRef(initial);
  const initialValue = useMemo(() => () => (first.current ??= { value: unwrap(initialRef.current) }).value, []);
  const set = useMemo(() => setterOf(store, key, initialValue), [store, key, initialValue]);
  return [valueOf(store, key, initialValue), set, store.info];
}

function unwrap<T>(initial: T | (() => T)): T {
  return typeof initial === "function" ? (initial as () => T)() : initial;
}

/**
 * A part drawn by a React component. `View` gets the part's live context and renders again whenever
 * it changed. React itself comes from the view, shared by every part on the page.
 */
export function reactPart<P extends z.ZodObject, T extends string>(
  component: ComponentDefinition<P, T>,
  View: (props: { ctx: PartContext<z.output<P>, T> }) => ReactNode,
): PartDefinition<P, T> {
  const roots = new WeakMap<HTMLElement, Root>();
  return definePart(
    component,
    (element, ctx) => {
      let root = roots.get(element);
      if (!root) roots.set(element, (root = createRoot(element)));
      root.render(createElement(View, { ctx }));
    },
    {
      dispose(element) {
        roots.get(element)?.unmount();
        roots.delete(element);
      },
    },
  );
}
