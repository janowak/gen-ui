import { definePart } from "@app-mcp/kit";
import header from "./component";
import "./style.css";

/** A part with no framework: `render` runs again on every change, so it sets what the DOM should be. */
export default definePart(header, (root, ctx) => {
  const props = ctx.props ?? ctx.partial ?? {};
  root.className = "header";
  root.replaceChildren(
    ...line("eyebrow", props.eyebrow),
    row(props.title, props.badge, props.tone ?? "neutral"),
    ...line("subtitle", props.subtitle),
  );
});

function line(className: string, text: string | undefined): HTMLElement[] {
  if (!text) return [];
  const element = document.createElement("p");
  element.className = className;
  element.textContent = text;
  return [element];
}

function row(title: string | undefined, badge: string | undefined, tone: string): HTMLElement {
  const element = document.createElement("div");
  element.className = "row";
  const heading = document.createElement("h2");
  heading.textContent = title ?? "";
  element.append(heading);
  if (badge) {
    const pill = document.createElement("span");
    pill.className = "badge";
    pill.dataset.tone = tone;
    pill.textContent = badge;
    element.append(pill);
  }
  return element;
}
