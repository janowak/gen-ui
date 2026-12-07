import { reactPart } from "@app-mcp/kit/react";
import stat from "./component";
import "./style.css";

const ARROW = { up: "↑", down: "↓", flat: "→" };

/** A React part. React comes from the view: every React part on the page shares one copy. */
export default reactPart(stat, ({ ctx }) => {
  const { label, value, change, trend = "flat" } = ctx.props ?? ctx.partial ?? {};
  return (
    <div className="stat">
      <div className="label">{label}</div>
      <div className="value">{value ?? "…"}</div>
      {change && (
        <div className="change" data-trend={trend}>
          <span aria-hidden="true">{ARROW[trend]}</span> {change}
        </div>
      )}
    </div>
  );
});
