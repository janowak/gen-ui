import { reactPart } from "@app-mcp/kit/react";
import accordion from "./component";
import "./style.css";

/**
 * A React part that takes children and keeps state. `ctx.useState` is saved per render and kept
 * apart for every part on the page, so a re-rendered message comes back with the same section open.
 */
export default reactPart(accordion, ({ ctx }) => {
  const props = ctx.props ?? ctx.partial ?? {};
  const [open, setOpen] = ctx.useState<number | null>(props.open ?? 0, "open");
  return (
    <div className="accordion">
      {(props.sections ?? []).map((section, index) => (
        <section key={index} data-open={open === index || undefined}>
          <button type="button" aria-expanded={open === index} onClick={() => setOpen(open === index ? null : index)}>
            <span className="chevron" aria-hidden="true" />
            <span className="title">{section?.title}</span>
            {section?.hint && <span className="hint">{section.hint}</span>}
          </button>
          {/* Children stay mounted when closed, so what the user did inside them is kept. */}
          <div className="body" hidden={open !== index}>
            <slot name={String(index)} />
          </div>
        </section>
      ))}
    </div>
  );
});
