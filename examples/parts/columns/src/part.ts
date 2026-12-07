import { definePart } from "@app-mcp/kit";
import columns from "./component";
import "./style.css";

/** A part that takes children: child `i` shows wherever `<slot name="i">` is. */
export default definePart(columns, (root, ctx) => {
  root.className = "columns";
  root.style.setProperty("--min", `${ctx.props?.min ?? ctx.partial?.min ?? 160}px`);
  while (root.children.length > ctx.children) root.lastElementChild!.remove();
  for (let i = root.children.length; i < ctx.children; i++) {
    const slot = document.createElement("slot");
    slot.name = String(i);
    root.append(slot);
  }
});
