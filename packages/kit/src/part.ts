import type { z } from "zod";
import type { ComponentDefinition } from "./define.js";
import { mount } from "./mount.js";
import type { ComponentContext, RuntimeOptions } from "./runtime.js";

/** What a part sees: a component's context, plus how many child parts the view gave it. */
export interface PartContext<P, T extends string> extends ComponentContext<P, T> {
  /** Child parts placed in this one. Child `i` shows wherever the part renders `<slot name="i">`. */
  readonly children: number;
}

export type PartContextOf<C> = C extends ComponentDefinition<infer P, infer T> ? PartContext<z.output<P>, T> : never;

export interface PartOptions {
  /** Called when the view removes the part, with the element it rendered into. */
  dispose?(root: HTMLElement): void;
}

/**
 * A component as a piece of a page. The default export of a part module (`src/part.ts`): a view
 * loads the module, gives each use its own element and calls `render` with it.
 */
export interface PartDefinition<P extends z.ZodObject = z.ZodObject, T extends string = string> extends PartOptions {
  component: ComponentDefinition<P, T>;
  /**
   * Draws the part into `root` and runs again whenever `ctx` changed, like `mount`'s render. `root`
   * is the part's own element: nothing else draws into it, and what was drawn last time is still there.
   * In a view it sits in a shadow root, so style it with classes, not with `html`, `body` or ids.
   */
  render(root: HTMLElement, ctx: PartContext<z.output<P>, T>): void;
}

/**
 * Describes how a component draws itself, once, for both places it can appear: alone under its own
 * `render_<name>` tool (`mountPart` in index.html) and as a part of a view (`render_view`).
 */
export function definePart<P extends z.ZodObject, T extends string>(
  component: ComponentDefinition<P, T>,
  render: PartDefinition<P, T>["render"],
  options: PartOptions = {},
): PartDefinition<P, T> {
  return { component, render, ...options };
}

/**
 * Runs a part as a whole page: what index.html calls for a component that also has its own tool.
 * Connects to the host like `mount` and draws the part into `target`.
 */
export function mountPart<P extends z.ZodObject, T extends string>(
  part: PartDefinition<P, T>,
  target: HTMLElement = document.body,
  options: RuntimeOptions = {},
): PartContext<z.output<P>, T> {
  const root = document.createElement("div");
  target.append(root);
  let context: PartContext<z.output<P>, T> | undefined;
  mount(
    part.component,
    (ctx) => {
      // The context's fields are live getters: inheriting from it keeps them live.
      context ??= Object.create(ctx, { children: { value: 0, enumerable: true } }) as PartContext<z.output<P>, T>;
      part.render(root, context);
    },
    options,
  );
  return context!;
}
