import { definePart, type PartContextOf } from "@app-mcp/kit";
import rating from "./component";
import "./style.css";

/**
 * A registry component built with @app-mcp/kit and no UI framework, written once as a part: alone
 * it is the page behind render_rating (index.html calls `mountPart`), and in a view it sits next to
 * other parts. The kit validates props, applies host styles and the workspace theme (`--app-mcp-*`),
 * only calls tools the server approved, and keeps the rating per render (`ctx.useState`) so a
 * re-rendered message stays rated.
 */

type Context = PartContextOf<typeof rating>;

/** What one rating on the page is doing right now. A view may show several. */
interface Local {
  saving: number; // stars being saved
  message: string;
}
const locals = new WeakMap<HTMLElement, Local>();

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function render(root: HTMLElement, ctx: Context) {
  let local = locals.get(root);
  if (!local) {
    locals.set(root, (local = { saving: 0, message: "" }));
    root.className = "card";
    const stars = element("div", "stars");
    stars.setAttribute("role", "radiogroup");
    stars.setAttribute("aria-label", "Rating");
    root.replaceChildren(element("p", "question"), stars, element("div", "status"));
  }
  const [questionEl, starsEl, statusEl] = root.children as unknown as [HTMLElement, HTMLElement, HTMLElement];

  questionEl.textContent = ctx.props?.question ?? ctx.partial?.question ?? "…";
  if (ctx.status === "error") {
    starsEl.replaceChildren();
    statusEl.textContent = ctx.error ?? "Something went wrong.";
    return;
  }

  const [saved, , state] = ctx.useState<number | undefined>(undefined);
  const selected = saved ?? local.saving;
  const locked = ctx.status !== "ready" || !state.restored || saved !== undefined || local.saving > 0;
  const max = ctx.props?.max ?? 5;
  starsEl.replaceChildren(
    ...Array.from({ length: max }, (_, i) => i + 1).map((n) => {
      const button = document.createElement("button");
      button.textContent = "★";
      button.setAttribute("role", "radio");
      button.setAttribute("aria-label", `${n} star${n > 1 ? "s" : ""}`);
      button.setAttribute("aria-checked", String(n === selected));
      if (n <= selected) button.dataset.on = "";
      button.disabled = locked;
      button.onclick = () => void rate(root, ctx, local, n);
      return button;
    }),
  );
  statusEl.textContent = saved !== undefined ? "Thanks for your rating!" : local.message;
}

async function rate(root: HTMLElement, ctx: Context, local: Local, stars: number) {
  const { question, subject, max = 5 } = ctx.props!;
  local.saving = stars;
  local.message = "Saving…";
  render(root, ctx);

  const summary = `The user rated "${question}" ${stars}/${max}.`;
  // The render id makes a repeated save (the view closed mid-save, then the user rated again) a no-op.
  const result = await ctx.tools.call("save_rating", { stars, question, subject, request_id: ctx.viewId });
  local.saving = 0;
  if (result.ok) {
    await ctx.model.update(`${summary} It was saved.`);
  } else if (result.unavailable) {
    // Tools don't run here (e.g. a registry preview): hand the rating to the conversation instead.
    await ctx.model.send(summary);
  } else {
    local.message = "Could not save. Try again.";
    return render(root, ctx);
  }
  const [, setSaved] = ctx.useState<number | undefined>(undefined);
  setSaved(stars); // re-renders
}

export default definePart(rating, render);
