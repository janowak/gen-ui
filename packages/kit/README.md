# @app-mcp/kit

Build components for MCP Apps hosts (Claude, ChatGPT, …) and publish them with app-mcp. Describe the component once with `defineComponent`: props are a Zod schema, validated in the view and published as the tool's input schema. `mount` wires it to the host: props as the model streams them, host styles and your theme, per-render state, and tool calls.

```ts
import { defineComponent, z } from "@app-mcp/kit";

export default defineComponent({
  name: "my_poll",
  description: "Ask the user to pick one of a few options.",
  props: z.object({ question: z.string(), options: z.array(z.string()) }),
});
```

The `appMcp()` Vite plugin (`@app-mcp/kit/vite`) builds a single-file `dist/index.html` and `dist/app-mcp.component.json`. Start a component with `npx @app-mcp/cli init`.

## Parts and views

A component can also be a part: a piece the model places in a page next to other parts, with one `render_view` tool for all of them. Say so with `surfaces`, and describe how it draws itself once with `definePart`:

```ts
// src/component.ts
export default defineComponent({ name: "stat", description: "One figure with its label.", surfaces: ["part"], props: z.object({ label: z.string(), value: z.string() }) });

// src/part.ts
import { definePart } from "@app-mcp/kit";
import stat from "./component";
import "./style.css";

export default definePart(stat, (root, ctx) => {
  root.textContent = `${ctx.props?.label}: ${ctx.props?.value}`;
});
```

- `surfaces: ["part"]` needs no index.html and takes no tool slot. `["tool", "part"]` keeps the component's own `render_<name>` tool too: its index.html calls `mountPart(part)`.
- The plugin builds `dist/part.js` and `dist/part.css`. `@app-mcp/kit`, `zod`, `react` and `react-dom` stay imports that the view resolves, so a page with ten React parts loads React once. With React, use `reactPart` from `@app-mcp/kit/react`.
- In a view each part sits in its own shadow root: style it with classes, not `html`, `body` or ids. The theme's `--app-mcp-*` variables and the host's `--color-*` variables reach it as usual.
- `children: true` lets a part hold other parts: child `i` shows wherever the part renders `<slot name="i">`.
- `ctx.useState` is saved per part, so a re-rendered message comes back as the user left it.

`app-mcp publish` sends the part with the component, and `app-mcp serve` serves views locally. In the registry an environment has one view page that follows its current parts, so a re-rendered message shows the newest version of each part. Examples: `examples/parts` and `examples/rating`.

See [app-mcp.com](https://app-mcp.com).
