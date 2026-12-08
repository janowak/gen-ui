import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { manifestKey } from "@app-mcp/runtime/publish";
import type { Refresher, Store } from "./app.js";
import { testRegistry } from "./testing.js";

const html = (label: string) => `<!doctype html><html><body>${label}</body></html>`;
const rating = () => ({
  name: "rating",
  description: "Ask for a star rating.",
  props: { type: "object", properties: {} },
  tools: [],
});
const workflow = {
  name: "add_item",
  description: "The user wants to add an item.",
  instructions: "Show a form and submit to create_item.",
  params: [],
};

let app: Awaited<ReturnType<typeof testRegistry>>["app"];
let store: Store;
let refresher: Refresher;
let acme: string;
let admin: string;
let publisher: string;

// The company's server: its refresh endpoint records what app-mcp sent and answers 202, slowly when asked.
let receiver: Server;
let refreshUrl: string;
let received: { environment: string; revision: number; type: string }[] = [];
let delayMs = 0;

function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.request(path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const revision = async (environment = "prod") => (await store.environment(acme, environment))!.revision;

beforeAll(async () => {
  ({ app, store, refresher } = await testRegistry({ allowPrivateWebhooks: true }));
  acme = await store.createWorkspace("acme");
  await store.createEnvironment(acme, "staging");
  admin = await store.createToken(acme, "admin", "test");
  publisher = await store.createToken(acme, "publish", "ci");

  receiver = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      received.push(JSON.parse(raw));
      setTimeout(() => res.writeHead(202).end(), delayMs);
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  refreshUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/app-mcp/refresh`;
});

afterAll(() => receiver.close());

beforeEach(async () => {
  await refresher.idle();
  received = [];
  delayMs = 0;
});

describe("revisions", () => {
  it("bump on every change to what an environment serves, not on a re-run publish", async () => {
    const start = await revision();
    await store.publish(acme, rating(), html("v1"));
    expect(await revision()).toBe(start + 1);
    await store.publish(acme, rating(), html("v1")); // CI re-run: prod already serves it
    expect(await revision()).toBe(start + 1);

    const staging = await revision("staging");
    await store.deployVersion(acme, "rating", "1.1", "staging");
    expect(await revision("staging")).toBe(staging + 1);
    expect(await revision()).toBe(start + 1);

    await store.setTheme(acme, "prod", { light: { primary: "#16a34a" } });
    await store.saveWorkflow(acme, "prod", workflow);
    await store.deleteWorkflow(acme, "prod", workflow.name);
    await store.setInstructions(acme, "prod", "Acme.");
    expect(await revision()).toBe(start + 5);
  });

  it("are in the environment's manifest, served with an ETag until the next change", async () => {
    const path = `/assets/${manifestKey(acme, "prod")}`;
    const res = await call("GET", path);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, no-cache");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toMatchObject({ environment: "prod", revision: await revision() });
    const etag = res.headers.get("etag")!;
    expect(etag).toMatch(/^"[0-9a-f]+"$/);
    const unchanged = await call("GET", path, undefined, undefined, { "if-none-match": etag });
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get("etag")).toBe(etag);

    await store.setInstructions(acme, "prod", "Acme, again.");
    const changed = await call("GET", path, undefined, undefined, { "if-none-match": etag });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
    expect(await changed.json()).toMatchObject({ revision: await revision(), instructions: expect.stringContaining("Acme, again.") });

    expect(await (await call("GET", `/assets/${manifestKey(acme, "staging")}`)).json()).toMatchObject({
      environment: "staging",
      revision: await revision("staging"),
    });
    expect((await call("GET", `/assets/${manifestKey(acme, "nope")}`)).status).toBe(404);
  });
});

describe("refresh URLs", () => {
  it("are called after every change to their environment, with its revision", async () => {
    const set = await call("PUT", "/v1/environments/prod", admin, { refreshUrl });
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({
      name: "prod",
      refreshUrl,
      lastRefresh: null,
      manifestUrl: `http://localhost/assets/${manifestKey(acme, "prod")}`,
    });

    const published = await call("POST", "/v1/components", admin, { manifest: rating(), html: html("v1.1") });
    expect(published.status).toBe(201);
    await refresher.idle();
    expect(received).toEqual([{ type: "app-mcp.refresh", environment: "prod", revision: await revision() }]);

    // Saves straight to the store are changes too: theme, instructions and workflows.
    await store.setTheme(acme, "prod", null);
    await refresher.idle();
    expect(received.at(-1)).toEqual({ type: "app-mcp.refresh", environment: "prod", revision: await revision() });

    // Another environment's change doesn't reach prod's server.
    await store.deployVersion(acme, "rating", "1.2", "staging");
    await refresher.idle();
    expect(received).toHaveLength(2);

    const { environments } = (await (await call("GET", "/v1/environments", publisher)).json()) as {
      environments: { name: string; lastRefresh: unknown }[];
    };
    expect(environments.find((e) => e.name === "prod")?.lastRefresh).toMatchObject({ ok: true, status: 202 });
  });

  it("send one more call with the latest revision for changes made during a call", async () => {
    delayMs = 50;
    await store.saveWorkflow(acme, "prod", workflow);
    await store.saveWorkflow(acme, "prod", { ...workflow, description: "Adding things." });
    await store.deleteWorkflow(acme, "prod", workflow.name);
    await refresher.idle();
    expect(received).toHaveLength(2);
    expect(received.at(-1)?.revision).toBe(await revision());
  });

  it("record a failed call without failing the write", async () => {
    await call("PUT", "/v1/environments/prod", admin, { refreshUrl: "http://127.0.0.1:9/app-mcp/refresh" });
    expect((await call("PUT", "/v1/theme", admin, { theme: { light: { primary: "#000000" } } })).status).toBe(200);
    await refresher.idle();
    expect((await store.environment(acme, "prod"))?.lastRefresh).toMatchObject({ ok: false, error: expect.any(String) });

    await call("PUT", "/v1/environments/prod", admin, { refreshUrl: null });
    expect(await store.environment(acme, "prod")).toMatchObject({ refreshUrl: null, lastRefresh: null });
  });

  it("must be public https unless private webhooks are allowed, and are set by admins", async () => {
    const strict = await testRegistry();
    const ws = await strict.store.createWorkspace("strict");
    const token = await strict.store.createToken(ws, "admin", "test");
    const put = (body: unknown, as = token) =>
      strict.app.request("/v1/environments/prod", {
        method: "PUT",
        headers: { authorization: `Bearer ${as}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    expect(await (await put({ refreshUrl: "http://mcp.acme.test/app-mcp/refresh" })).json()).toEqual({
      error: "The refresh URL must use https.",
    });
    expect(await (await put({ refreshUrl: "https://127.0.0.1/app-mcp/refresh" })).json()).toEqual({
      error: "The refresh URL must be a public address.",
    });
    expect((await put({ refreshUrl: "https://mcp.acme.test/app-mcp/refresh" })).status).toBe(200);
    expect((await put({ refreshUrl: null }, await strict.store.createToken(ws, "publish", "ci"))).status).toBe(403);
    expect((await call("PUT", "/v1/environments/nope", admin, { refreshUrl })).status).toBe(404);
  });
});
