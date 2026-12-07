import type { AddressInfo } from "node:net";
import { createRegistryApp, loadAssets, openDatabase, type Store } from "@app-mcp/registry";
import { serve, type ServerType } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { connectAppMcp, mountAppMcp, type AppMcpClient } from "./index.js";

const html = (label: string) => `<!doctype html><html><body>${label}</body></html>`;
const rating = (description = "Ask the user to rate something.") => ({
  name: "rating",
  description,
  props: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
  tools: ["save_rating"],
});

let registry: ServerType;
let store: Store;
let acme: string;
let url: string;
let stagingUrl: string;
let token: string;
/** Requests the adapter sent to app-mcp. */
let upstream = 0;
const counted: typeof fetch = (input, init) => {
  upstream++;
  return fetch(input, init);
};

function listen(app: { fetch: (request: Request) => Response | Promise<Response> }): Promise<ServerType> {
  const server = serve({ fetch: app.fetch, port: 0 });
  return new Promise((resolve) => server.once("listening", () => resolve(server)));
}
const port = (server: ServerType) => (server.address() as AddressInfo).port;

/** The company's own server: its data tools plus app-mcp's, as a host sees it. */
async function companyServer(appMcp: AppMcpClient, watch = false) {
  const server = new McpServer({ name: "acme", version: "1.0.0" });
  server.registerTool(
    "search_customers",
    { description: "Search customers.", inputSchema: z.object({ query: z.string().optional() }) },
    async () => ({
      content: [{ type: "text", text: "[]" }],
    }),
  );
  const handle = await mountAppMcp(server, { appMcp, watch });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "host", version: "1.0.0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  return { client, handle, server };
}

async function resourceUri(client: Client, tool: string): Promise<string> {
  const found = (await client.listTools()).tools.find((t) => t.name === tool);
  return (found!._meta as { ui: { resourceUri: string } }).ui.resourceUri;
}

async function resourceText(client: Client, tool: string): Promise<string | undefined> {
  return ((await client.readResource({ uri: await resourceUri(client, tool) })).contents[0] as { text?: string }).text;
}

beforeAll(async () => {
  const created = createRegistryApp(openDatabase(":memory:"), { assets: await loadAssets() });
  store = created.store;
  acme = await store.createWorkspace("Acme");
  await store.createEnvironment(acme, "staging");
  token = await store.createToken(acme, "server", "acme-mcp");
  await store.publish(acme, rating(), html("rating v1"));
  await store.publish(acme, rating("Ask the user to rate something, with a comment."), html("rating v1.1"), "staging");
  await store.setTheme(acme, "prod", { light: { primary: "#16a34a" } });
  await store.saveWorkflow(acme, "prod", {
    name: "add_item",
    description: "The user wants to add an item.",
    instructions: "Show a form with the name and submit to create_item.",
    params: [{ name: "item", description: "What to add", required: false }],
  });
  registry = await listen(created.app);
  url = `http://localhost:${port(registry)}/w/acme/mcp`;
  stagingUrl = `http://localhost:${port(registry)}/w/acme/staging/mcp`;
});

afterAll(() => registry?.close());

describe("mountAppMcp", () => {
  const connect = (to = url) => connectAppMcp({ url: to, token, refreshSeconds: 0, fetch: counted, logger: { warn: () => {} } });

  it("puts app-mcp's tools and workflow prompts next to the company's own tools", async () => {
    const { client, handle } = await companyServer(connect());
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["search_customers", "render_form", "render_chart", "render_rating"]));
    expect(handle.tools()).not.toContain("search_customers");
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual(["add_item"]);

    const prompt = await client.getPrompt({ name: "add_item", arguments: { item: "a blue mug" } });
    expect((prompt.messages[0]!.content as { text: string }).text).toContain("item: a blue mug");
  });

  it("forwards calls and returns app-mcp's result: theme and view id", async () => {
    const { client } = await companyServer(connect());
    const rendered = await client.callTool({ name: "render_rating", arguments: { question: "How was it?" } });
    expect(rendered._meta).toMatchObject({ "app-mcp/theme": { light: { primary: "#16a34a" } } });
    expect(rendered._meta?.["app-mcp/viewId"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(rendered.structuredContent).toEqual({ appMcp: { id: rendered._meta?.["app-mcp/viewId"] } });
  });

  it("answers tools/list and resource reads from memory; only calls reach app-mcp", async () => {
    const { client } = await companyServer(connect());
    const before = upstream;
    expect(await resourceText(client, "render_rating")).toBe(html("rating v1"));
    expect(await resourceText(client, "render_rating")).toBe(html("rating v1"));
    await client.listTools();
    expect(upstream).toBe(before);

    await client.callTool({ name: "render_form", arguments: { fields: [{ name: "notes", label: "Notes", type: "textarea" }] } });
    expect(upstream).toBeGreaterThan(before);
  });

  it("serves the environment its client's URL points at", async () => {
    expect(await resourceText((await companyServer(connect())).client, "render_rating")).toBe(html("rating v1"));
    // Outside prod, app-mcp suffixes the names; the SDK mirrors them as listed.
    const staging = (await companyServer(connect(stagingUrl))).client;
    expect((await staging.listTools()).tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["search_customers", "render_form_staging", "render_chart_staging", "render_rating_staging"]),
    );
    expect(await resourceText(staging, "render_rating_staging")).toBe(html("rating v1.1"));
  });

  it("re-syncs long-lived servers and notifies the host when app-mcp changes", async () => {
    const appMcp = connect();
    const { client, handle } = await companyServer(appMcp, true);
    const notified = vi.fn();
    client.setNotificationHandler("notifications/tools/list_changed", notified);
    const uri = await resourceUri(client, "render_rating");

    // 1.2 is a revision of the same line: its description changes the tool, its URI stays.
    await store.deployVersion(acme, "rating", "1.2", "prod");
    await appMcp.refresh();
    await vi.waitFor(() => expect(notified).toHaveBeenCalled());
    expect(await resourceUri(client, "render_rating")).toBe(uri);
    // The line's URI now reads the new revision, for messages rendered before it too.
    expect(await resourceText(client, "render_rating")).toBe(html("rating v1.1"));
    handle.close();
    await store.deployVersion(acme, "rating", "1.1", "prod");
  });

  it("returns a clear error when app-mcp is unreachable", async () => {
    const second = createRegistryApp(openDatabase(":memory:"), { assets: await loadAssets() });
    const ws = await second.store.createWorkspace("Down");
    const down = await listen(second.app);
    const appMcp = connectAppMcp({
      url: `http://localhost:${port(down)}/w/down/mcp`,
      token: await second.store.createToken(ws, "server", "down"),
      refreshSeconds: 0,
      logger: { warn: () => {} },
    });
    const { client } = await companyServer(appMcp);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("render_form");

    await new Promise<void>((resolve) => {
      down.close(() => resolve());
      (down as unknown as { closeAllConnections(): void }).closeAllConnections();
    });
    const result = await client.callTool({
      name: "render_form",
      arguments: { fields: [{ name: "notes", label: "Notes", type: "textarea" }] },
    });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0]?.text).toBe("app-mcp is unavailable right now, try again shortly.");
  });

  it("mounts nothing with a bad token, and says why", async () => {
    const warn = vi.fn();
    const appMcp = connectAppMcp({ url, token: "gnu_server_nope", refreshSeconds: 0, logger: { warn } });
    const { client } = await companyServer(appMcp);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["search_customers"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not list app-mcp's tools"));
  });
  it("preserves resource CSP through the adapter, for the current line and older ones", async () => {
    const meta = { ui: { csp: { resourceDomains: ["https://assets.app-mcp.com"] } } };
    const component = { ...rating(), name: "static_csp", csp: meta.ui.csp };
    await store.publish(acme, component, html("static old"));
    // A breaking change: new messages get line 2, old ones keep reading line 1.
    const published = await store.publish(acme, { ...component, props: { type: "object", properties: {} } }, html("static new"));
    expect(published.version).toBe("2.1");
    const appMcp = connect();
    const { client, handle } = await companyServer(appMcp);
    try {
      const uri = await resourceUri(client, "render_static_csp");
      expect(uri).toBe("ui://app-mcp/c/static_csp/2");
      expect((await client.readResource({ uri })).contents[0]).toMatchObject({ text: html("static new"), _meta: meta });
      expect((await client.readResource({ uri: "ui://app-mcp/c/static_csp/1" })).contents[0]).toMatchObject({
        text: html("static old"),
        _meta: meta,
      });

      // A compatible build changes no tool, only what the line's URI reads: the copy kept here follows it.
      await store.publish(acme, { ...component, props: { type: "object", properties: {} } }, html("static newer"));
      await appMcp.refresh();
      expect((await client.readResource({ uri })).contents[0]).toMatchObject({ text: html("static newer") });
    } finally {
      handle.close();
      await client.close();
      appMcp.close();
    }
  });
});
