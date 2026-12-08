import {
  ChartSpec,
  COMPONENT_CONTRACT,
  componentMetadata,
  DEFAULT_ENVIRONMENT,
  describeParts,
  FormSpec,
  isCommand,
  isPart,
  isTool,
  MANIFEST_FORMAT,
  serverInstructions,
  ViewSpec,
  type Catalog,
  type CatalogComponent,
  type ComponentManifest,
  type EnvironmentManifest,
  type ManifestResource,
  type ManifestTool,
  type Theme,
} from "@app-mcp/format";
import { serveManifest } from "@app-mcp/sdk";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { contentHash, document, type UiBundle, type ViewBundle, type ViewName } from "./views.js";

/** An environment's catalog plus the document of each component in it, by component name. */
export interface Snapshot {
  catalog: Catalog;
  bundles: Record<string, UiBundle>;
  /**
   * The page behind `render_view` (`viewDocument`), which loads the catalog's parts. Absent where
   * parts can't be served as files, such as over stdio: then there is no `render_view`.
   */
  view?: UiBundle;
  /**
   * Documents of component lines the catalog no longer gives new messages, by `<name>/<ref>`: messages
   * rendered on them keep loading.
   */
  lines?: Record<string, UiBundle>;
  /** The environment's revision. Default 0. */
  revision?: number;
}

/** Where custom components, workflows and the theme come from: the registry's files, or files on disk. */
export interface CatalogSource {
  snapshot(environment: string): Promise<Snapshot | undefined>;
}

export interface ManifestOptions {
  /** The built-in form and chart views (`viewBundles`). */
  views: Record<ViewName, ViewBundle>;
  /**
   * Environment the manifest is for. Default prod. Elsewhere, tool and prompt names end in
   * `_<environment>` (`render_form_staging`), so an environment's connector can sit next to prod's.
   */
  environment?: string;
  /** Overrides the catalog's theme. */
  theme?: Theme | null;
  /**
   * Whether views can call tools on the server (option sources, chart sources, submit tools). True for
   * every published manifest: it is served from a server with data tools. False only where a host
   * connects to `app-mcp serve` directly, which only renders. Default true.
   */
  dataTools?: boolean;
}

/** Components already reported as too new, so per-request builds warn once per process. */
const tooNew = new Set<string>();

const inputSchema = (schema: z.ZodType) => z.toJSONSchema(schema, { io: "input", target: "draft-2020-12" }) as Record<string, unknown>;
let builtInSchemas: { form: Record<string, unknown>; chart: Record<string, unknown>; view: Record<string, unknown> } | undefined;
const schemas = () => (builtInSchemas ??= { form: inputSchema(FormSpec), chart: inputSchema(ChartSpec), view: inputSchema(ViewSpec) });

/** MCP Apps metadata for a tool that renders into `uri`, in both the current and the legacy key, as ext-apps writes it. */
const appMeta = (uri: string) => ({ ui: { resourceUri: uri }, "ui/resourceUri": uri });

const resource = (uri: string, name: string, value: UiBundle, csp?: ComponentManifest["csp"]): ManifestResource => {
  const { html, _meta } = document(value);
  const meta = csp ? componentMetadata(csp, _meta) : _meta;
  return { uri, name, text: html, ...(meta ? { _meta: meta } : {}) };
};

/**
 * What an environment serves, as the manifest the SDK serves from a company's own server: the built-in
 * form and chart, `render_view` over the parts, a tool per component, their documents, older lines and
 * the workflow prompts.
 */
export function buildManifest(snapshot: Snapshot | undefined, options: ManifestOptions): EnvironmentManifest {
  const { views } = options;
  const environment = options.environment ?? DEFAULT_ENVIRONMENT;
  const dataTools = options.dataTools ?? true;
  const catalog = snapshot?.catalog;
  const suffix = environment === DEFAULT_ENVIRONMENT ? "" : `_${environment}`;
  const label = suffix ? ` (${environment})` : "";
  const tools: ManifestTool[] = [];
  const resources: ManifestResource[] = [];

  // An environment can turn the built-in form and chart tools off.
  if (catalog?.builtIns !== false) {
    for (const view of Object.values(views)) resources.push(resource(view.uri, `app-mcp ${view.name}`, view));
    tools.push({
      name: `render_form${suffix}`,
      title: `Show form${label}`,
      description:
        "Show an interactive form to the user inside the chat. Use it to collect structured input instead of asking question by question. " +
        (dataTools
          ? "Field types: text, textarea, email, number, date, checkbox, switch, radio, select, multiselect, resource_select, resource_multiselect. " +
            "resource_select / resource_multiselect load options by calling a tool (source.toolName) with source.params (fill the tool's required parameters) " +
            "and send the user's search text in source.searchParam; map results with itemsPath, idPath, labelPath. " +
            "With `submit`, the form calls submit.toolName with the field values (keyed by field name) merged into submit.params; field names must match that tool's parameters. " +
            "If that tool takes an idempotency key (e.g. request_id), set submit.idempotencyParam to its name: the form passes one id per rendered form, so a repeated submit is ignored. " +
            "Without `submit`, the values are sent back to the conversation. Do not call the submit tool yourself."
          : "Field types: text, textarea, email, number, date, checkbox, switch, radio, select, multiselect. " +
            "This server has no data tools: give options inline and leave out `submit`. The values are sent back to the conversation, where you can act on them."),
      inputSchema: schemas().form,
      _meta: appMeta(views.form.uri),
      run: { kind: "form" },
    });
    tools.push({
      name: `render_chart${suffix}`,
      title: `Show chart${label}`,
      description:
        "Show a chart (line, bar, area, pie, donut) inside the chat. " +
        (dataTools
          ? "Three ways to pass data: " +
            "data.rows (rows you already have; map them with `x` and `series`), " +
            "data.categories + data.series (chart-native values for small charts), or " +
            "data.source (the chart calls a tool itself; use for ~200+ rows or live data, optionally with refreshSeconds). "
          : "Two ways to pass data: " +
            "data.rows (rows you already have; map them with `x` and `series`), or " +
            "data.categories + data.series (chart-native values for small charts). This server has no data tools, so data.source is not available. ") +
        "Pie and donut plot the first series.",
      inputSchema: schemas().chart,
      _meta: appMeta(views.chart.uri),
      run: { kind: "chart" },
    });
  }

  // Components: render_<name>, each backed by its line's ui:// document, which follows the line.
  const parts: ComponentManifest[] = [];
  const current = new Set<string>();
  for (const component of catalog?.components ?? []) {
    if (!servable(component)) continue;
    const value = snapshot!.bundles[component.name];
    const { manifest, ref } = component;
    if (value !== undefined && isTool(manifest)) {
      const uri = `ui://app-mcp/c/${manifest.name}/${ref}`;
      current.add(`${manifest.name}/${ref}`);
      resources.push(resource(uri, `app-mcp ${manifest.name}`, value, manifest.csp));
      tools.push({
        name: `render_${manifest.name}${suffix}`,
        title: `${manifest.title ?? manifest.name}${label}`,
        description: manifest.description,
        inputSchema: manifest.props,
        _meta: appMeta(uri),
        run: { kind: "component", title: manifest.title ?? manifest.name },
      });
    }
    if (isPart(manifest)) parts.push(manifest);
  }

  // Parts: one render_view tool for all of them. The model composes a page from the list in its description.
  if (snapshot?.view && parts.length) {
    const doc = document(snapshot.view);
    const uri = `ui://app-mcp/view/${contentHash(JSON.stringify(doc))}`;
    resources.push(resource(uri, "app-mcp view", doc));
    tools.push({
      name: `render_view${suffix}`,
      title: `Show view${label}`,
      description:
        "Show a page composed of this workspace's parts inside the chat, top to bottom. Use it when one answer needs several pieces together " +
        "(a heading, figures, sections, an action). Only the parts below exist; there is no free text or HTML, so put every word in a part's props. " +
        "Parts listed as taking children hold other parts in `children`.\n\nParts:\n" +
        describeParts(parts),
      inputSchema: schemas().view,
      _meta: appMeta(uri),
      run: {
        kind: "view",
        parts: parts.map((part) => ({ name: part.name, props: part.props, ...(part.children ? { children: true } : {}) })),
      },
    });
  }

  const lines: Record<string, ManifestResource> = {};
  for (const [key, value] of Object.entries(snapshot?.lines ?? {})) {
    if (current.has(key)) continue;
    const [name, ref] = key.split("/");
    lines[key] = resource(`ui://app-mcp/c/${name}/${ref}`, `app-mcp ${name}`, value);
  }

  // Workflows with params are slash commands (MCP prompts) taking them. The others are in the instructions.
  const prompts = (catalog?.workflows ?? []).filter(isCommand).map((workflow) => ({
    name: `${workflow.name}${suffix}`,
    title: `${workflow.title ?? workflow.name}${label}`,
    description: workflow.description,
    arguments: workflow.params.map((p) => ({ name: p.name, description: p.description, required: Boolean(p.required) })),
    instructions: workflow.instructions,
  }));

  const instructions = catalog ? serverInstructions(catalog.instructions, catalog.workflows) : undefined;
  return {
    format: MANIFEST_FORMAT,
    environment,
    revision: snapshot?.revision ?? 0,
    ...(instructions ? { instructions } : {}),
    theme: options.theme !== undefined ? options.theme : (catalog?.theme ?? null),
    dataTools,
    tools,
    resources,
    lines,
    prompts,
  };
}

/** Built with a newer @app-mcp/kit than this app-mcp serves: it would render without data it expects. */
function servable(component: CatalogComponent): boolean {
  if ((component.manifest.contract ?? 0) <= COMPONENT_CONTRACT) return true;
  if (!tooNew.has(component.hash)) {
    tooNew.add(component.hash);
    console.warn(
      `[app-mcp] skipping ${component.name}@${component.version}: needs component contract ${component.manifest.contract}, this app-mcp serves ${COMPONENT_CONTRACT}. Update app-mcp.`,
    );
  }
  return false;
}

/** What `mountAppMcp` registered. `remove()` takes it all off the server, which tells connected clients the lists changed. */
export interface Mounted {
  remove(): void;
}

export interface AppMcpOptions extends ManifestOptions {
  /** Custom components, workflows and the theme. */
  registry?: CatalogSource;
}

/** Registers `render_form`, `render_chart`, `render_view` and the catalog's components and prompts on an MCP server, from its manifest. */
export async function mountAppMcp(server: McpServer, options: AppMcpOptions): Promise<Mounted> {
  const environment = options.environment ?? DEFAULT_ENVIRONMENT;
  const snapshot = await options.registry?.snapshot(environment);
  const served = serveManifest(server);
  served.update(buildManifest(snapshot, options));
  return { remove: () => served.remove() };
}
