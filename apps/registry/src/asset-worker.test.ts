import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker from "./asset-worker.js";

const key = `${"a".repeat(64)}.js`;
let cache: Map<string, Response>;
beforeEach(() => {
  cache = new Map();
  vi.stubGlobal("caches", {
    default: {
      async match(request: Request) {
        return cache.get(request.url)?.clone();
      },
      async put(request: Request, response: Response) {
        cache.set(request.url, response);
      },
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

it("serves and caches public assets without initializing any registry/auth state", async () => {
  const body = new TextEncoder().encode("window.ready = true;");
  const get = vi.fn(async () => ({ arrayBuffer: async () => body.buffer, httpMetadata: { contentType: "text/javascript" } }));
  const env = { ASSET_BUCKET: { get }, STATIC_ASSETS: { fetch: vi.fn(async () => new Response("not found", { status: 404 })) } };
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
  };
  const request = new Request(`https://assets.app-mcp.com/assets/${key}`);
  const first = await worker.fetch(request, env, ctx);
  expect(await first.text()).toBe("window.ready = true;");
  expect(first.headers.get("cache-control")).toContain("immutable");
  expect(first.headers.get("access-control-allow-origin")).toBe("*");
  expect(first.headers.get("set-cookie")).toBeNull();
  await Promise.all(pending);
  const second = await worker.fetch(request, env, ctx);
  expect(await second.text()).toBe("window.ready = true;");
  expect(get).toHaveBeenCalledTimes(1);
  const head = await worker.fetch(new Request(request, { method: "HEAD" }), env, ctx);
  expect(await head.text()).toBe("");
  expect(head.headers.get("content-type")).toBe("text/javascript");
  for (const path of ["/health", "/mcp", "/sign-in", "/assets/invalid.js"])
    expect((await worker.fetch(new Request(`https://assets.app-mcp.com${path}`), env, ctx)).status).toBe(404);
});

it("serves deployed built-ins with a configurable URL and does not cache misses", async () => {
  const env = {
    APP_MCP_ASSET_URL: "https://cdn.acme.test/components/",
    ASSET_BUCKET: { get: vi.fn(async () => null) },
    STATIC_ASSETS: {
      fetch: vi.fn(async (request: Request) =>
        new URL(request.url).pathname === `/assets/${key}` ? new Response("built in") : new Response("missing", { status: 404 }),
      ),
    },
  };
  const ctx = { waitUntil: vi.fn() };
  const response = await worker.fetch(new Request(`https://cdn.acme.test/components/${key}`), env, ctx);
  expect(await response.text()).toBe("built in");
  const missing = await worker.fetch(new Request(`https://cdn.acme.test/components/${"b".repeat(64)}.js`), env, ctx);
  expect(missing.status).toBe(404);
  expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
});

it("serves a line's pointer for a minute, and never the registry's own files in the same bucket", async () => {
  const pointer = "p/0b9f3c52-8a51-4c0e-9a57-1f2f4a6f0c11/prod/rating/3.js";
  const body = new TextEncoder().encode("document.open();");
  const get = vi.fn(async (asked: string) =>
    asked === pointer ? { arrayBuffer: async () => body.buffer, httpMetadata: { contentType: "text/javascript; charset=utf-8" } } : null,
  );
  const staticAssets = vi.fn(async () => new Response("built in"));
  const env = { ASSET_BUCKET: { get }, STATIC_ASSETS: { fetch: staticAssets } };
  const ctx = { waitUntil: vi.fn() };
  const response = await worker.fetch(new Request(`https://assets.app-mcp.com/assets/${pointer}`), env, ctx);
  expect(await response.text()).toBe("document.open();");
  expect(response.headers.get("cache-control")).toBe("public, max-age=60");
  expect(response.headers.get("access-control-allow-origin")).toBe("*");

  // A pointer that isn't in the bucket is missing: built-in assets are never served in its place.
  const missing = "p/0b9f3c52-8a51-4c0e-9a57-1f2f4a6f0c11/prod/rating/4.js";
  expect((await worker.fetch(new Request(`https://assets.app-mcp.com/assets/${missing}`), env, ctx)).status).toBe(404);
  expect(staticAssets).not.toHaveBeenCalled();

  for (const path of [
    "/assets/registry/w/a/environments/prod.json",
    "/assets/p/a/prod/rating/3.js",
    "/registry/w/a/environments/prod.json",
  ])
    expect((await worker.fetch(new Request(`https://assets.app-mcp.com${path}`), env, ctx)).status).toBe(404);
  expect(get).toHaveBeenCalledTimes(2);
});
