import { assetHeaders, assetKind, assetResponse } from "@app-mcp/runtime/publish";

interface Env {
  APP_MCP_ASSET_URL?: string;
  STATIC_ASSETS: { fetch(request: Request): Promise<Response> };
  ASSET_BUCKET: {
    get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; httpMetadata?: { contentType?: string } } | null>;
  };
}

type EdgeCache = { match(request: Request): Promise<Response | undefined>; put(request: Request, response: Response): Promise<void> };

/**
 * The public asset host: what views load and each environment's manifest, from R2. Scripts, styles and
 * pointers go through the edge cache; manifests are read fresh, so a server sees a publish at its next poll.
 */
export default {
  async fetch(request: Request, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> {
    const assetBase = new URL(env.APP_MCP_ASSET_URL ?? "https://assets.app-mcp.com/assets/");
    const url = new URL(request.url);
    const prefix = assetBase.pathname.endsWith("/") ? assetBase.pathname : `${assetBase.pathname}/`;
    if (!url.pathname.startsWith(prefix) || (request.method !== "GET" && request.method !== "HEAD"))
      return new Response("Not found", { status: 404 });
    const key = url.pathname.slice(prefix.length);
    const kind = assetKind(key);
    if (!kind) return new Response("Not found", { status: 404 });

    const stored = async () => {
      const object = await env.ASSET_BUCKET.get(key);
      return object
        ? { body: new Uint8Array(await object.arrayBuffer()), contentType: object.httpMetadata?.contentType ?? "application/octet-stream" }
        : undefined;
    };
    if (kind === "manifest") {
      const asset = await stored();
      return asset ? assetResponse(request, asset, kind) : new Response("Not found", { status: 404 });
    }

    const cache = (globalThis as unknown as { caches: { default: EdgeCache } }).caches.default;
    const cacheKey = new Request(url.href, { method: "GET" });
    let response = await cache.match(cacheKey);
    if (!response) {
      const asset = await stored();
      if (asset) response = await assetResponse(cacheKey, asset, kind);
      else if (kind === "immutable") {
        const deployed = await env.STATIC_ASSETS.fetch(new Request(new URL(`/assets/${key}`, request.url)));
        if (deployed.ok)
          response = new Response(deployed.body, {
            headers: assetHeaders(key.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8"),
          });
      }
      if (!response) return new Response("Not found", { status: 404 });
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
    }
    return request.method === "HEAD" ? new Response(null, response) : response;
  },
};
