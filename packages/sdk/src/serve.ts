import {
  ChartSpec,
  checkView,
  COMPONENT_LINE_TEMPLATE,
  FormSpec,
  NO_DATA_TOOLS_META_KEY,
  promptMessage,
  THEME_META_KEY,
  VIEW_CONTENT_KEY,
  VIEW_ID_META_KEY,
  ViewSpec,
  type EnvironmentManifest,
  type ManifestPart,
  type ManifestPrompt,
  type ManifestResource,
  type ManifestTool,
} from "@app-mcp/format";
import {
  fromJsonSchema,
  ResourceNotFoundError,
  ResourceTemplate,
  type CallToolResult,
  type JsonSchemaType,
  type McpServer,
  type RegisteredPrompt,
  type RegisteredResource,
  type RegisteredResourceTemplate,
  type RegisteredTool,
} from "@modelcontextprotocol/server";
import type { z } from "zod";

export const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";

/** What changed on the server with an update, so a long-lived server can tell its clients. */
export interface SurfaceChange {
  tools: boolean;
  resources: boolean;
  prompts: boolean;
}

/** An environment manifest served from an MCP server. `update` swaps in a newer manifest; `remove` takes it all off. */
export interface ServedManifest {
  update(manifest: EnvironmentManifest): SurfaceChange;
  /** app-mcp tools currently on the server. */
  tools(): string[];
  remove(): void;
}

export interface ServeManifestOptions {
  /** Called whenever one of the manifest's tools, documents or prompts is used. */
  onUse?: () => void;
}

type Mounted<H> = Map<string, { key: string; handle: H }>;

/** Brings registered items in line with `wanted`, re-registering any whose definition changed. Returns true if anything changed. */
function mirror<T, H extends { remove(): void }>(mounted: Mounted<H>, wanted: Map<string, T>, register: (item: T) => H): boolean {
  let changed = false;
  for (const [name, entry] of mounted) {
    const item = wanted.get(name);
    if (item && JSON.stringify(item) === entry.key) continue;
    entry.handle.remove();
    mounted.delete(name);
    changed = true;
  }
  for (const [name, item] of wanted) {
    if (mounted.has(name)) continue;
    mounted.set(name, { key: JSON.stringify(item), handle: register(item) });
    changed = true;
  }
  return changed;
}

const error = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

/** Zod's issues as one readable line each. */
function issues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.map(String).join(".");
    return path ? `${path}: ${issue.message}` : issue.message;
  });
}

const invalid = (tool: string, problems: string[]) =>
  error(`Invalid arguments for ${tool}:\n${problems.map((p) => `- ${p}`).join("\n")}\nFix them and call ${tool} again.`);

/** What a form or chart makes its view call: tool-backed fields, the submit tool or a chart source. */
function toolUses(spec: FormSpec | ChartSpec): string[] {
  if ("fields" in spec) {
    const fields = spec.fields.flatMap((f) =>
      f.type === "resource_select" || f.type === "resource_multiselect" ? [`field "${f.name}" (${f.source.toolName})`] : [],
    );
    return spec.submit ? [...fields, `submit (${spec.submit.toolName})`] : fields;
  }
  return "source" in spec.data ? [`data.source (${spec.data.source.toolName})`] : [];
}

function noDataTools(uses: string[], tool: string): CallToolResult {
  return error(
    `This server has no data tools, so ${uses.join(", ")} cannot work. Pass options and data inline, leave out submit, and call ${tool} again.`,
  );
}

/** Checks each part's props against its JSON Schema, with the MCP server's own validator. */
function propsChecker(parts: ManifestPart[]) {
  const validators = new Map(parts.map((part) => [part.name, fromJsonSchema(part.props as JsonSchemaType)]));
  return async (name: string, props: Record<string, unknown>): Promise<string[]> => {
    const result = await validators.get(name)!["~standard"].validate(props);
    return (result.issues ?? []).map((issue) => {
      const path = (issue.path ?? []).map((key) => (typeof key === "object" ? key.key : key)).join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    });
  };
}

/**
 * Registers an environment manifest on an MCP server: its tools, which run here, the documents they
 * render into, older component lines for messages rendered earlier, and the workflow prompts.
 * Nothing is forwarded anywhere: the manifest has everything a call needs.
 */
export function serveManifest(server: McpServer, options: ServeManifestOptions = {}): ServedManifest {
  const tools: Mounted<RegisteredTool> = new Map();
  const resources: Mounted<RegisteredResource> = new Map();
  const prompts: Mounted<RegisteredPrompt> = new Map();
  let current: EnvironmentManifest | undefined;
  let template: RegisteredResourceTemplate | undefined;
  const used = () => options.onUse?.();

  /** What every render result carries: a fresh render id (views key their saved state by it), the theme and the no-data-tools flag. */
  function rendered(text: string): CallToolResult {
    const id = crypto.randomUUID();
    const theme = current?.theme;
    return {
      content: [{ type: "text", text }],
      structuredContent: { [VIEW_CONTENT_KEY]: { id } },
      _meta: {
        [VIEW_ID_META_KEY]: id,
        ...(current?.dataTools === false ? { [NO_DATA_TOOLS_META_KEY]: true } : {}),
        ...(theme ? { [THEME_META_KEY]: theme } : {}),
      },
    };
  }

  async function run(tool: ManifestTool, args: Record<string, unknown>): Promise<CallToolResult> {
    const dataTools = current?.dataTools !== false;
    switch (tool.run.kind) {
      case "form": {
        const parsed = FormSpec.safeParse(args);
        if (!parsed.success) return invalid(tool.name, issues(parsed.error));
        const spec = parsed.data;
        const uses = dataTools ? [] : toolUses(spec);
        if (uses.length) return noDataTools(uses, tool.name);
        const fields = `${spec.fields.length} field${spec.fields.length === 1 ? "" : "s"}`;
        const then = spec.submit
          ? `When the user submits, the form calls ${spec.submit.toolName} and you receive the submitted values and result in context.`
          : "When the user submits, the values arrive as a message.";
        return rendered(`Showing form${spec.title ? ` "${spec.title}"` : ""} (${fields}). ${then}`);
      }
      case "chart": {
        const parsed = ChartSpec.safeParse(args);
        if (!parsed.success) return invalid(tool.name, issues(parsed.error));
        const spec = parsed.data;
        const uses = dataTools ? [] : toolUses(spec);
        if (uses.length) return noDataTools(uses, tool.name);
        const what = "source" in spec.data ? `data from ${spec.data.source.toolName}` : "the provided data";
        return rendered(`Showing ${spec.type} chart${spec.title ? ` "${spec.title}"` : ""} with ${what}.`);
      }
      case "component":
        return rendered(`Showing ${tool.run.title}.`);
      case "view": {
        const parsed = ViewSpec.safeParse(args);
        if (!parsed.success) return invalid(tool.name, issues(parsed.error));
        const spec = parsed.data;
        const check = propsChecker(tool.run.parts);
        const parts = tool.run.parts.map((part) => ({ ...part, description: "" }));
        const problems = await checkView(spec, parts as never, (part, props) => check(part.name, props));
        if (problems.length)
          return error(`The view was not shown:\n${problems.map((p) => `- ${p}`).join("\n")}\nFix it and call ${tool.name} again.`);
        const names = [...new Set(spec.parts.map((part) => part.component))].join(", ");
        return rendered(`Showing view${spec.title ? ` "${spec.title}"` : ""} (${names}).`);
      }
      default:
        return error(`${tool.name} has a kind of run this SDK doesn't know. Update @app-mcp/sdk.`);
    }
  }

  const registerTool = (tool: ManifestTool) =>
    server.registerTool(
      tool.name,
      {
        ...(tool.title ? { title: tool.title } : {}),
        description: tool.description,
        inputSchema: fromJsonSchema(tool.inputSchema as JsonSchemaType),
        _meta: tool._meta,
      },
      async (args: unknown) => {
        used();
        return run(tool, (args ?? {}) as Record<string, unknown>);
      },
    );

  const contents = (resource: ManifestResource, uri = resource.uri) => ({
    contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: resource.text, ...(resource._meta ? { _meta: resource._meta } : {}) }],
  });

  const registerResource = (resource: ManifestResource) =>
    server.registerResource(resource.name, resource.uri, { mimeType: RESOURCE_MIME_TYPE }, async () => {
      used();
      return contents(resource);
    });

  function registerPrompt(prompt: ManifestPrompt) {
    const config = { ...(prompt.title ? { title: prompt.title } : {}), description: prompt.description };
    const message = (values: Record<string, string | undefined>) => {
      used();
      return { messages: [{ role: "user" as const, content: { type: "text" as const, text: promptMessage(prompt, values) } }] };
    };
    if (!prompt.arguments.length) return server.registerPrompt(prompt.name, config, () => message({}));
    const argsSchema = fromJsonSchema<Record<string, string>>({
      type: "object",
      properties: Object.fromEntries(prompt.arguments.map((a) => [a.name, { type: "string", description: a.description }])),
      required: prompt.arguments.filter((a) => a.required).map((a) => a.name),
    });
    return server.registerPrompt(prompt.name, { ...config, argsSchema }, (values) => message(values));
  }

  /** Every document of a component line, current or older, for messages a host renders again. */
  function registerTemplate() {
    return server.registerResource(
      "app-mcp component line",
      new ResourceTemplate(COMPONENT_LINE_TEMPLATE, { list: undefined }),
      { mimeType: RESOURCE_MIME_TYPE },
      async (uri, { name, ref }) => {
        used();
        const found = current?.resources.find((r) => r.uri === uri.href) ?? current?.lines[`${String(name)}/${String(ref)}`];
        if (!found) throw new ResourceNotFoundError(uri.href);
        return contents(found, uri.href);
      },
    );
  }

  return {
    update(manifest) {
      current = manifest;
      template ??= registerTemplate();
      return {
        tools: mirror(tools, new Map(manifest.tools.map((t) => [t.name, t])), registerTool),
        resources: mirror(resources, new Map(manifest.resources.map((r) => [r.uri, r])), registerResource),
        prompts: mirror(prompts, new Map(manifest.prompts.map((p) => [p.name, p])), registerPrompt),
      };
    },
    tools: () => [...tools.keys()],
    remove() {
      for (const mounted of [tools, resources, prompts] as Mounted<{ remove(): void }>[]) {
        for (const { handle } of mounted.values()) handle.remove();
        mounted.clear();
      }
      template?.remove();
      template = undefined;
      current = undefined;
    },
  };
}
