import { definePart } from "@app-mcp/kit";
import note from "./component.js";
import "./style.css";

export default definePart(note, (root, ctx) => {
  root.className = "note";
  root.textContent = ctx.props?.text ?? ctx.partial?.text ?? "";
});
