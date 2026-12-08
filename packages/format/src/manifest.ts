import type { Theme } from "./theme.js";

/**
 * An environment manifest: everything one environment serves, as one JSON file the SDK reads and serves
 * from your own MCP server. app-mcp writes it on every change to the environment, next to the views'
 * static files (`e/<workspace>/<environment>.json`), and `app-mcp serve` answers it at `/manifest.json`.
 *
 * It holds the MCP surface ready to register (tool definitions with JSON Schemas, `ui://` documents,
 * prompts) plus how each tool runs, so an SDK in any language serves it without app-mcp in the call.
 */
export const MANIFEST_FORMAT = 1;

/** A `ui://` document: what `resources/read` returns for it. */
export interface ManifestResource {
  uri: string;
  name: string;
  text: string;
  _meta?: Record<string, unknown>;
}

/** A part `render_view` can place: its name, props schema and whether it holds children. */
export interface ManifestPart {
  name: string;
  props: Record<string, unknown>;
  children?: boolean;
}

/** How a tool runs on your server. Every kind returns a render result; `view` checks the composed page first. */
export type ManifestRun =
  | { kind: "form" }
  | { kind: "chart" }
  | { kind: "component"; title: string }
  | { kind: "view"; parts: ManifestPart[] };

export interface ManifestTool {
  name: string;
  title?: string;
  description: string;
  /** JSON Schema of the arguments. */
  inputSchema: Record<string, unknown>;
  /** MCP Apps metadata: `ui.resourceUri` names the document the tool renders into. */
  _meta: Record<string, unknown>;
  run: ManifestRun;
}

/** A workflow with params: a slash command. Its message is `instructions`, then each given argument as `name: value`. */
export interface ManifestPrompt {
  name: string;
  title?: string;
  description: string;
  arguments: { name: string; description: string; required: boolean }[];
  instructions: string;
}

export interface EnvironmentManifest {
  format: typeof MANIFEST_FORMAT;
  environment: string;
  /** Goes up by one with every change to the environment. */
  revision: number;
  /** For your server's own instructions: the environment's instructions and its workflows without params. */
  instructions?: string;
  theme: Theme | null;
  /**
   * Whether views may call tools on the server (option sources, chart sources, submit tools). True in
   * every published manifest: your server has your data tools. False only where a host connects to
   * `app-mcp serve` directly.
   */
  dataTools: boolean;
  tools: ManifestTool[];
  /** The documents the tools render into. */
  resources: ManifestResource[];
  /**
   * Documents of component lines no current tool points at, by `<name>/<ref>`: messages rendered on an
   * older line keep loading it through `ui://app-mcp/c/<name>/<ref>`.
   */
  lines: Record<string, ManifestResource>;
  prompts: ManifestPrompt[];
}

/** The message a workflow prompt sends: its instructions, then each argument the user gave. */
export function promptMessage(
  prompt: Pick<ManifestPrompt, "arguments" | "instructions">,
  args: Record<string, string | undefined>,
): string {
  const given = prompt.arguments.filter((a) => args[a.name]?.trim()).map((a) => `${a.name}: ${args[a.name]!.trim()}`);
  return given.length ? `${prompt.instructions.trim()}\n\n${given.join("\n")}` : prompt.instructions.trim();
}

/** The `ui://` template older component lines are read through. */
export const COMPONENT_LINE_TEMPLATE = "ui://app-mcp/c/{name}/{ref}";
