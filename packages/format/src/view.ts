import { z } from "zod";
import type { ComponentManifest } from "./registry.js";

/**
 * Where a component can appear: `tool` gives it its own `render_<name>` tool, `part` lets the model
 * place it in a view (`render_view`). A component that is only a part takes no tool slot.
 */
export const Surface = z.enum(["tool", "part"]);
export type Surface = z.infer<typeof Surface>;

/** A component without `surfaces` is a tool, as before parts existed. */
export const isTool = (manifest: Pick<ComponentManifest, "surfaces">) => manifest.surfaces?.includes("tool") ?? true;
export const isPart = (manifest: Pick<ComponentManifest, "surfaces">) => manifest.surfaces?.includes("part") ?? false;

/** A part's files, relative to its manifest: an ES module that default-exports `definePart(...)`, and its styles. */
export const PartFiles = z.object({ js: z.string().min(1), css: z.string().min(1).optional() });
export type PartFiles = z.infer<typeof PartFiles>;

/**
 * Modules every part shares instead of bundling: the specifier a part imports, and the file the
 * view's import map points it at. @app-mcp/kit builds them once; a view loads each at most once,
 * however many parts use it.
 */
export const VIEW_SHARED_MODULES = {
  "@app-mcp/kit": "kit.js",
  "@app-mcp/kit/react": "kit-react.js",
  zod: "zod.js",
  react: "react.js",
  "react-dom": "react-dom.js",
  "react-dom/client": "react-dom-client.js",
  "react/jsx-runtime": "react-jsx-runtime.js",
} as const;

/** The view page's own script, next to the shared modules. */
export const VIEW_SHELL_MODULE = "shell.js";

/** Id of the JSON script in the view page that lists the parts it can load. */
export const VIEW_PARTS_ELEMENT = "app-mcp-parts";

/** What the view page knows about each part: where its module and styles are. */
export type ViewPartTable = Record<string, { js: string; css?: string }>;

const MAX_PARTS = 40;
const MAX_CHILDREN = 24;

export interface ViewNode {
  component: string;
  props?: Record<string, unknown>;
  children?: ViewNode[];
}

/** How deep parts nest: the top level, its children and theirs. Spelled out, so the tool schema has no `$ref`. */
function node(children?: z.ZodType<ViewNode>): z.ZodType<ViewNode> {
  return z.object({
    component: z.string().describe("Name of a part from the list in the tool description."),
    props: z.record(z.string(), z.unknown()).optional().describe("The part's props, as listed for it."),
    ...(children
      ? { children: z.array(children).max(MAX_CHILDREN).optional().describe("Child parts, only for parts listed as taking children.") }
      : {}),
  }) as z.ZodType<ViewNode>;
}

/** `render_view`: a page the model composes from the workspace's parts, top to bottom. */
export const ViewSpec = z.object({
  title: z.string().max(120).optional().describe("What the view is, for the transcript. Not shown; use a part for a visible heading."),
  parts: z
    .array(node(node(node())))
    .min(1)
    .max(MAX_PARTS)
    .describe("The parts, shown top to bottom."),
});
export type ViewSpec = z.infer<typeof ViewSpec>;

type JsonSchema = {
  type?: unknown;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  description?: string;
};

/** A JSON Schema as a short TypeScript-like type, enough for a model to fill it in. */
function signature(schema: JsonSchema | undefined, depth = 0): string {
  if (!schema) return "unknown";
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  if (schema.type === "array") return `${signature(schema.items, depth)}[]`;
  if (schema.type === "object" && schema.properties) {
    if (depth > 2) return "object";
    const required = new Set(schema.required ?? []);
    const fields = Object.entries(schema.properties).map(
      ([name, value]) => `${name}${required.has(name) ? "" : "?"}: ${signature(value, depth + 1)}`,
    );
    return `{ ${fields.join("; ")} }`;
  }
  return typeof schema.type === "string" ? (schema.type === "integer" ? "number" : schema.type) : "unknown";
}

/** One line per prop that says something the type doesn't. */
function propNotes(schema: JsonSchema): string[] {
  return Object.entries(schema.properties ?? {}).flatMap(([name, value]) =>
    value.description ? [`    ${name}: ${value.description}`] : [],
  );
}

/** The parts a view can use, as the model reads them in the `render_view` tool description. */
export function describeParts(parts: ComponentManifest[]): string {
  return parts
    .map((part) => {
      const lines = [
        `- ${part.name}${part.children ? " (takes children)" : ""}: ${part.description}`,
        `    props: ${signature(part.props as JsonSchema)}`,
        ...propNotes(part.props as JsonSchema),
      ];
      return lines.join("\n");
    })
    .join("\n");
}

/**
 * What is wrong with a view, one readable line each, for the model to fix: unknown parts, children
 * where none are taken, and whatever `checkProps` reports for a part's props.
 */
export async function checkView(
  spec: ViewSpec,
  parts: ComponentManifest[],
  checkProps: (part: ComponentManifest, props: Record<string, unknown>) => string[] | Promise<string[]>,
): Promise<string[]> {
  const byName = new Map(parts.map((part) => [part.name, part]));
  const problems: string[] = [];
  const visit = async (nodes: ViewNode[], path: string) => {
    for (const [index, item] of nodes.entries()) {
      const where = `${path}[${index}]`;
      const part = byName.get(item.component);
      if (!part) {
        problems.push(`${where}: there is no part "${item.component}". Parts: ${[...byName.keys()].join(", ")}.`);
        continue;
      }
      for (const problem of await checkProps(part, item.props ?? {})) problems.push(`${where} (${part.name}) props: ${problem}`);
      if (item.children?.length && !part.children) problems.push(`${where} (${part.name}) takes no children.`);
      else if (item.children) await visit(item.children, `${where}.children`);
    }
  };
  await visit(spec.parts, "parts");
  return problems;
}
