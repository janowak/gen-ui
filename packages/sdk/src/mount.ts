import type { McpServer } from "@modelcontextprotocol/server";
import type { AppMcpClient } from "./client.js";
import { serveManifest } from "./serve.js";

export interface AppMcpOptions {
  /** From `connectAppMcp`, once per process and environment: its URL picks the environment this server serves. */
  appMcp: AppMcpClient;
  /**
   * Long-lived (stateful) servers: re-sync when the manifest changes (a publish, a theme, instructions or
   * workflow save) and notify the client with list_changed. Leave off for per-request servers.
   */
  watch?: boolean;
}

export interface AppMcpHandle {
  /** app-mcp tools currently on the server. */
  tools(): string[];
  /** Stops watching the manifest. */
  close(): void;
}

/**
 * Puts app-mcp's tools (`render_form`, `render_chart`, `render_view`, `render_<component>`), their
 * `ui://` documents and the workflow prompts on your MCP server, next to your own tools. They run here,
 * from the environment's manifest: no call leaves your server. app-mcp's views call your tools through
 * the host.
 */
export async function mountAppMcp(server: McpServer, { appMcp, watch = false }: AppMcpOptions): Promise<AppMcpHandle> {
  await appMcp.ready();
  const served = serveManifest(server, { onUse: () => appMcp.used() });
  const sync = () => {
    const manifest = appMcp.manifest();
    return manifest ? served.update(manifest) : { tools: false, resources: false, prompts: false };
  };
  sync();
  const unsubscribe = watch
    ? appMcp.onChange(() => {
        try {
          const changed = sync();
          if (changed.tools) server.sendToolListChanged();
          if (changed.resources) server.sendResourceListChanged();
          if (changed.prompts) server.sendPromptListChanged();
        } catch (error) {
          console.warn(`[app-mcp] could not update app-mcp's tools: ${error}`);
        }
      })
    : () => {};
  return { tools: served.tools, close: unsubscribe };
}
