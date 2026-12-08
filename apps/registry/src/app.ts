import { MAX_PUBLISH_BYTES } from "@app-mcp/format";
import { assetKind, assetResponse, memoryFiles, type RegistryFiles, type StaticHosting } from "@app-mcp/runtime/publish";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createApi } from "./api.js";
import type { Database } from "./db.js";
import { refreshServers, type Refresher } from "./refresh.js";
import { Store } from "./store.js";
import type { Quotas, RateLimits } from "./quotas.js";
import type { Assets } from "./views.js";

export { Store, RegistryError, type Scope } from "./store.js";
export type { Database } from "./db.js";
export type { Refresher } from "./refresh.js";
export type { Assets } from "./views.js";
export { HOSTED_QUOTAS, type Quotas, type RateLimiter, type RateLimits } from "./quotas.js";

export interface RegistryAppOptions {
  /** The built-ins (hosted in `staticHosting`) and pages the registry serves, loaded by the runtime it runs on. */
  assets: Assets;
  /** Where the files views load and each environment's manifest go, and the public URL they're served at. */
  staticHosting: StaticHosting;
  /** Where bundles, component logs and environment catalogs are kept. Default: memory (tests, throwaway registries). */
  files?: RegistryFiles;
  /** Let refresh URLs use http and private addresses. For self-hosted installs and tests. */
  allowPrivateWebhooks?: boolean;
  /** Public URL of the registry. With static hosting on another origin, that origin serves only assets. */
  baseURL?: string;
  /** Caps on what a workspace can make (hosted). Default: none. */
  quotas?: Quotas;
  /** Request rate limits per workspace (Cloudflare bindings). Default: none. */
  rateLimits?: RateLimits;
}

/**
 * The registry without accounts: the /v1 API, and the static files it publishes when it serves them
 * itself. Runtime-neutral: Node and Workers share it.
 */
export function createRegistryApp(db: Database, options: RegistryAppOptions): { app: Hono; store: Store; refresher: Refresher } {
  const hosting = options.staticHosting;
  const store = new Store(db, options.files ?? memoryFiles(), {
    hosting,
    views: options.assets.builtIns.views,
    quotas: options.quotas,
    viewRuntime: options.assets.builtIns.viewRuntime,
  });
  const app = new Hono();
  app.use(bodyLimit({ maxSize: MAX_PUBLISH_BYTES * 2 }));
  const assetURL = new URL(hosting.baseURL.endsWith("/") ? hosting.baseURL : `${hosting.baseURL}/`);
  const prefix = assetURL.pathname;
  app.use(async (c, next) => {
    const url = new URL(c.req.url);
    if (
      options.baseURL &&
      assetURL.origin !== new URL(options.baseURL).origin &&
      url.origin === assetURL.origin &&
      (!url.pathname.startsWith(prefix) || !["GET", "HEAD"].includes(c.req.method))
    )
      return c.notFound();
    await next();
  });
  app.get(`${prefix}*`, async (c) => {
    const key = new URL(c.req.url).pathname.slice(prefix.length);
    const kind = assetKind(key);
    if (!kind) return c.notFound();
    const asset = await hosting.store.get(key);
    if (!asset) return c.notFound();
    return assetResponse(c.req.raw, asset, kind);
  });
  app.get("/health", (c) => c.json({ ok: true }));
  app.route("/v1", createApi(store, options));
  // Companies' servers reload their manifest right after a change, if their environment has a refresh URL.
  const refresher = refreshServers(store, { allowPrivate: options.allowPrivateWebhooks });
  return { app, store, refresher };
}
