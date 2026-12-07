import { definePart } from "@app-mcp/kit";
import keyValues from "./component";
import "./style.css";

export default definePart(keyValues, (root, ctx) => {
  const list = document.createElement("dl");
  for (const item of (ctx.props ?? ctx.partial)?.items ?? []) {
    const label = document.createElement("dt");
    label.textContent = item?.label ?? "";
    const value = document.createElement("dd");
    value.textContent = item?.value ?? "";
    list.append(label, value);
  }
  root.replaceChildren(list);
});
