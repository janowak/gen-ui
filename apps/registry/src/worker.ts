import builtInsJSON from "../dist-static-views.txt";
import { r2Files, type R2Bucket, type StaticAssetStore } from "@app-mcp/runtime/publish";
import signIn from "../dist-web/sign-in.html";
import cli from "../dist-web/cli.html";
import { enableAccounts } from "./accounts.js";
import { createRegistryApp, HOSTED_QUOTAS, type RateLimiter, type Refresher } from "./app.js";
import { authConfigFromEnv } from "./auth.js";
import { d1Database, type D1Binding } from "./db-d1.js";
import { builtInsFromJSON } from "./views.js";
import type { ExecutionContext, Hono } from "hono";

// The registry on Cloudflare Workers, with D1 as its database (wrangler.jsonc). main.ts runs it on Node.

interface Env {
  DB: D1Binding;
  // Public assets (content-addressed JS/CSS, pointers) at its root; the registry's own files under registry/,
  // which the asset Worker never serves.
  ASSET_BUCKET: R2Bucket;
  // Rate limiting bindings (wrangler.jsonc "ratelimits")
  WRITE_LIMITER?: RateLimiter;
}

interface Registry {
  app: Hono;
  refresher: Refresher;
  /** better-auth's setup and its one-time check of the D1 schema, which every auth request waits on. */
  ready: Promise<unknown>;
  /** Writes the manifests environments don't have yet, once per isolate, off the request path. */
  backfill: () => Promise<unknown>;
}

async function create(env: Env): Promise<Registry> {
  const settings = env as unknown as Record<string, string | undefined>;
  // A random secret per isolate would break every session and connector on the next isolate.
  if (!settings.APP_MCP_AUTH_SECRET) throw new Error("APP_MCP_AUTH_SECRET is not set. Run: wrangler secret put APP_MCP_AUTH_SECRET");
  const db = d1Database(env.DB);
  const config = authConfigFromEnv(settings);
  const assetStore: StaticAssetStore = {
    async put(key, body, contentType) {
      await env.ASSET_BUCKET.put(key, body, { httpMetadata: { contentType } });
    },
    async get(key) {
      const object = await env.ASSET_BUCKET.get(key);
      return object
        ? { body: new Uint8Array(await object.arrayBuffer()), contentType: object.httpMetadata?.contentType ?? "application/octet-stream" }
        : undefined;
    },
    async delete(key) {
      await env.ASSET_BUCKET.delete(key);
    },
  };
  const staticHosting = { baseURL: settings.APP_MCP_ASSET_URL ?? "https://assets.app-mcp.com/assets/", store: assetStore };
  const assets = { builtIns: builtInsFromJSON(builtInsJSON, staticHosting.baseURL), pages: { "sign-in": signIn, cli } };
  const { app, store, refresher } = createRegistryApp(db, {
    assets,
    staticHosting,
    files: r2Files(env.ASSET_BUCKET),
    baseURL: config.baseURL,
    quotas: config.mode === "hosted" ? HOSTED_QUOTAS : undefined,
    rateLimits: { writes: env.WRITE_LIMITER },
  });
  const auth = enableAccounts(app, db, store, config, assets);
  let backfill: Promise<unknown> | undefined;
  return {
    app,
    refresher,
    ready: auth.$context.then((context) => context.checkSchema?.()),
    backfill: () => (backfill ??= store.writeMissingManifests().catch((error) => console.error("Writing missing manifests failed", error))),
  };
}

// One registry per isolate: the bindings and settings don't change between its requests.
let pendingRegistry: Promise<Registry> | undefined;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (!pendingRegistry)
      pendingRegistry = create(env).catch((error) => {
        pendingRegistry = undefined;
        throw error;
      });
    ctx.waitUntil(pendingRegistry.then((r) => r.ready));
    const registry = await pendingRegistry;
    await registry.ready;
    ctx.waitUntil(registry.backfill());
    const response = await registry.app.fetch(request, env, ctx);
    // A change starts its refresh URL calls during the request: keep the isolate until they're done.
    ctx.waitUntil(registry.refresher.idle());
    return response;
  },
};
