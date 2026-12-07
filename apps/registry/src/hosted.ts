import { DEFAULT_ENVIRONMENT, serverInstructions } from "@app-mcp/format";
import { mountAppMcp, type UiBundle, type CatalogSource } from "@app-mcp/runtime";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { Context, Hono } from "hono";
import { cors } from "hono/cors";
import { ALLOWED } from "./api.js";
import type { RegistryAppOptions } from "./app.js";
import { loaderShell, pointerKey, VIEW_POINTER } from "./static-assets.js";
import { servedParts, toCatalog, type EnvironmentFile, type Store, type WorkspaceInfo } from "./store.js";
import { consoleMcpLogger, describeMcpRequest, mcpOutcome, type McpLogLine } from "./mcp-log.js";
import { builtInViews } from "./views.js";

/**
 * Who the end-user MCP serves. Public: anyone with the URL of a workspace that didn't make it private,
 * with no data tools. Upstream: a company's own MCP server, forwarding app-mcp's tools through
 * @app-mcp/sdk with a server token; views call the company's data tools on that server.
 */
type Hosted = { workspace: WorkspaceInfo; environment: string; dataTools: boolean; origin: string };
type BundleLookup = (hash: string) => Promise<UiBundle | undefined>;

/**
 * Bundles never change for a hash, so hosted servers built per request share them from memory.
 * Keys include the workspace (no cross-tenant sharing by hash); least recently used go first.
 */
function bundleCache(store: Store, maxBytes = 64 * 1024 * 1024) {
  const entries = new Map<string, UiBundle>();
  let bytes = 0;
  return async (workspaceId: string, hash: string): Promise<UiBundle | undefined> => {
    const key = `${workspaceId}:${hash}`;
    const hit = entries.get(key);
    if (hit !== undefined) {
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    }
    const html = await store.resource(workspaceId, hash);
    if (html === undefined) return undefined;
    entries.set(key, html);
    bytes += JSON.stringify(html).length;
    for (const [oldest, value] of entries) {
      if (bytes <= maxBytes) break;
      entries.delete(oldest);
      bytes -= JSON.stringify(value).length;
    }
    return html;
  };
}

/**
 * What one environment's MCP serves, from its catalog file: the line of each component new messages
 * get, and any line it has served for messages rendered earlier.
 *
 * With static hosting a line's document is its loader, the same for every revision, and the line's
 * public pointer names the scripts and styles. Without, it is the line's current bundle, inline.
 */
export function environmentCatalog(
  state: EnvironmentFile,
  workspaceId: string,
  environment: string,
  bundle: BundleLookup,
  hosting: RegistryAppOptions["staticHosting"],
  viewRuntime?: string,
): CatalogSource {
  /**
   * The page behind `render_view`: a loader for the environment's view pointer, which names the parts it
   * serves now. The same document whatever is published, so its `ui://` URI never changes.
   */
  function view(): UiBundle | undefined {
    if (!hosting || !viewRuntime || !Object.keys(servedParts(state)).length) return undefined;
    const origin = new URL(hosting.baseURL).origin;
    return {
      html: loaderShell(hosting, pointerKey(workspaceId, environment, VIEW_POINTER.name, VIEW_POINTER.line)),
      // Part styles are fetched by the page, hence connectDomains.
      _meta: { ui: { csp: { resourceDomains: [origin], connectDomains: [origin] } } },
    };
  }
  async function document(name: string, ref: string): Promise<UiBundle | undefined> {
    const line = /^[1-9]\d*$/.test(ref) ? state.components[name]?.lines[ref] : undefined;
    const served = line && (await bundle(line.hash));
    if (!served) return undefined;
    if (!hosting) return served;
    const meta = typeof served === "string" ? undefined : served._meta;
    return { html: loaderShell(hosting, pointerKey(workspaceId, environment, name, Number(ref))), ...(meta ? { _meta: meta } : {}) };
  }
  return {
    async snapshot() {
      const catalog = toCatalog(environment, state);
      const bundles: Record<string, UiBundle> = {};
      await Promise.all(
        catalog.components.map(async ({ name, ref }) => {
          const value = await document(name, ref);
          if (value !== undefined) bundles[name] = value;
        }),
      );
      return { catalog, bundles, view: view() };
    },
    bundle: document,
  };
}

/** Where the workspace's connector icon is served; the hash in the query lets hosts cache it for good. */
export const iconPath = (slug: string) => `/w/${slug}/icon`;

/**
 * One environment's end-user MCP: app-mcp's forms, charts and components, presented with the workspace's
 * branding. Its instructions carry the workflows without params; those with params are slash commands.
 */
export async function createHostedMcp(
  store: Store,
  { workspace, environment, dataTools, origin }: Hosted,
  options: RegistryAppOptions,
  bundle?: BundleLookup,
): Promise<McpServer> {
  const lookup = bundle ?? ((hash: string) => store.resource(workspace.id, hash));
  const [branding, state] = await Promise.all([store.branding(workspace.id), store.served(workspace.id, environment)]);
  const source = environmentCatalog(state, workspace.id, environment, lookup, options.staticHosting, options.assets.viewRuntime);
  const snapshot = await source.snapshot(environment);
  const label = environment === DEFAULT_ENVIRONMENT ? "" : ` (${environment})`;
  const instructions = snapshot && serverInstructions(snapshot.catalog.instructions, snapshot.catalog.workflows);
  const server = new McpServer(
    {
      name: `${workspace.name}${label}`,
      title: `${branding.title ?? workspace.name}${label}`,
      version: "0.1.0",
      ...(branding.description ? { description: branding.description } : {}),
      ...(branding.websiteUrl ? { websiteUrl: branding.websiteUrl } : {}),
      ...(branding.icon
        ? {
            icons: [
              {
                src: `${origin}${iconPath(workspace.slug)}?v=${branding.icon.hash}`,
                mimeType: branding.icon.type,
                ...(branding.icon.type === "image/svg+xml" ? { sizes: ["any"] } : {}),
              },
            ],
          }
        : {}),
    },
    instructions ? { instructions } : {},
  );
  await mountAppMcp(server, {
    views: builtInViews(options.assets),
    registry: { snapshot: async () => snapshot, bundle: source.bundle },
    environment,
    dataTools,
  });
  return server;
}

/**
 * End-user MCP at /w/<workspace>/mcp (prod) and /w/<workspace>/<environment>/mcp. The URL alone picks
 * the environment, so what a connector serves never depends on who switched what.
 * - With a server token: upstream for the company's own MCP server (@app-mcp/sdk), data tools on.
 * - Without: public, unless an admin made the workspace private. Anyone with the URL can render the
 *   workspace's forms, charts and components; form values go back to the conversation.
 */
export function enableHosting(app: Hono, store: Store, options: RegistryAppOptions): void {
  const bundles = bundleCache(store);

  // Browser-based MCP clients (MCP Inspector, the playground) call it cross-origin. No cookies, so no credentials.
  app.use(
    "/w/*",
    cors({
      origin: "*",
      allowHeaders: ["authorization", "content-type", "mcp-protocol-version", "mcp-session-id", "last-event-id"],
      exposeHeaders: ["mcp-session-id"],
    }),
  );

  // The resolved workspace travels in authInfo.extra, as in the management MCP; it is never read from headers.
  const mcp = createMcpHandler((ctx) => {
    const hosted = ctx.authInfo?.extra as Hosted;
    return createHostedMcp(store, hosted, options, (hash) => bundles(hosted.workspace.id, hash));
  });

  // Icons and serverInfo carry absolute URLs: the configured public URL, else the request's own origin.
  const origin = (c: Context) => options.baseURL ?? new URL(c.req.url).origin;

  async function resolve(c: Context, slug: string, environment: string): Promise<Hosted | Response> {
    const header = c.req.header("authorization");
    const found = await store.workspaceBySlug(slug);
    let hosted: Hosted;
    if (header) {
      const caller = await store.resolveToken(header.replace(/^Bearer\s+/i, ""));
      if (!caller) return c.json({ error: "Invalid token" }, 401);
      if (!found || caller.workspaceId !== found.id || !ALLOWED.server.includes(caller.scope))
        return c.json({ error: "This token can't use this workspace's app-mcp MCP." }, 403);
      hosted = { workspace: found, environment, dataTools: true, origin: origin(c) };
    } else {
      if (!found?.hosted) return c.json({ error: "No hosted app-mcp MCP at this address." }, 404);
      hosted = { workspace: found, environment, dataTools: false, origin: origin(c) };
    }
    if (!(await store.hasEnvironment(hosted.workspace.id, environment)))
      return c.json({ error: `No environment "${environment}" in this workspace.` }, 404);
    return hosted;
  }

  const log = options.mcpLog ?? consoleMcpLogger;

  const serve = async (c: Context) => {
    const started = Date.now();
    const workspace = String(c.req.param("workspace"));
    const environment = c.req.param("environment") ?? DEFAULT_ENVIRONMENT;
    const described = describeMcpRequest(c.req.raw);
    const limiter = options.rateLimits?.endUserMcp;
    const hosted =
      limiter && !(await limiter.limit({ key: workspace })).success
        ? c.json({ error: "Too many requests to this app-mcp MCP; try again in a minute." }, 429)
        : await resolve(c, workspace, environment);
    const response =
      hosted instanceof Response
        ? hosted
        : await mcp.fetch(c.req.raw, { authInfo: { token: "", clientId: "", scopes: [], extra: hosted } });
    // A GET is the long-lived notification stream: its body never ends, so only its status is logged.
    const outcome =
      hosted instanceof Response
        ? mcpOutcome(response).then(({ error }) => ({ outcome: "rejected" as const, ...(error ? { error } : {}) }))
        : c.req.method === "POST"
          ? mcpOutcome(response)
          : Promise.resolve({ outcome: response.status >= 400 ? ("error" as const) : ("ok" as const) });
    const line = Promise.all([described, outcome]).then(([request, result]) =>
      log({
        event: "mcp",
        workspace,
        environment,
        caller: c.req.header("authorization") ? "server" : "public",
        ...request,
        status: response.status,
        ...result,
        ms: Date.now() - started,
      } satisfies McpLogLine),
    );
    // Workers end the request when the response is sent; waitUntil lets the line finish. Node has no executionCtx.
    try {
      c.executionCtx.waitUntil(line);
    } catch {
      void line;
    }
    return response;
  };
  app.all("/w/:workspace/mcp", serve);
  app.all("/w/:workspace/:environment/mcp", serve);

  // The connector icon hosts show. Public even for private workspaces: hosts fetch it without the server token.
  app.get(iconPath(":workspace"), async (c) => {
    const workspace = await store.workspaceBySlug(String(c.req.param("workspace")));
    const icon = workspace && (await store.icon(workspace.id));
    if (!icon) return c.json({ error: "No icon" }, 404);
    c.header("content-type", icon.type);
    c.header("x-content-type-options", "nosniff");
    // An SVG opened directly runs no scripts and loads nothing.
    c.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
    c.header("cache-control", c.req.query("v") === icon.hash ? "public, max-age=31536000, immutable" : "public, max-age=300");
    return c.body(icon.bytes as Uint8Array<ArrayBuffer>);
  });

  // The environment's revision, next to its MCP: the SDK re-lists app-mcp's tools only when it changed.
  const revision = async (c: Context) => {
    const environment = c.req.param("environment") ?? DEFAULT_ENVIRONMENT;
    const hosted = await resolve(c, String(c.req.param("workspace")), environment);
    if (hosted instanceof Response) return hosted;
    const current = (await store.served(hosted.workspace.id, environment)).revision;
    const etag = `"${current}"`;
    c.header("etag", etag);
    c.header("cache-control", "no-store");
    if (c.req.header("if-none-match") === etag) return c.body(null, 304);
    return c.json({ revision: current });
  };
  app.get("/w/:workspace/revision", revision);
  app.get("/w/:workspace/:environment/revision", revision);
}
