import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  ChartSpec,
  FormSpec,
  MANIFEST_FORMAT,
  NO_DATA_TOOLS_META_KEY,
  THEME_META_KEY,
  VIEW_CONTENT_KEY,
  VIEW_ID_META_KEY,
  ViewSpec,
  type EnvironmentManifest,
} from "@app-mcp/format";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { connectAppMcp, mountAppMcp, type AppMcpClient } from "./index.js";

const schema = (spec: z.ZodType) => z.toJSONSchema(spec, { io: "input", target: "draft-2020-12" }) as Record<string, unknown>;
const ui = (uri: string) => ({ ui: { resourceUri: uri }, "ui/resourceUri": uri });
const html = (label: string) => `<!doctype html><html><body>${label}</body></html>`;
const ratingProps = { type: "object", properties: { question: { type: "string" } }, required: ["question"] };

/** A manifest as app-mcp publishes it: form, chart, a component, render_view over two parts, an older line and a workflow. */
function manifest(overrides: Partial<EnvironmentManifest> = {}, ratingRef = "2"): EnvironmentManifest {
  return {
    format: MANIFEST_FORMAT,
    environment: "prod",
    revision: 1,
    instructions: "Help with orders.",
    theme: { light: { primary: "#16a34a" } },
    dataTools: true,
    tools: [
      {
        name: "render_form",
        title: "Show form",
        description: "Show a form.",
        inputSchema: schema(FormSpec),
        _meta: ui("ui://app-mcp/form/abc"),
        run: { kind: "form" },
      },
      {
        name: "render_chart",
        title: "Show chart",
        description: "Show a chart.",
        inputSchema: schema(ChartSpec),
        _meta: ui("ui://app-mcp/chart/abc"),
        run: { kind: "chart" },
      },
      {
        name: "render_rating",
        title: "Rating",
        description: "Ask the user to rate something.",
        inputSchema: ratingProps,
        _meta: ui(`ui://app-mcp/c/rating/${ratingRef}`),
        run: { kind: "component", title: "Rating" },
      },
      {
        name: "render_view",
        title: "Show view",
        description: "Show a page of parts.",
        inputSchema: schema(ViewSpec),
        _meta: ui("ui://app-mcp/view/abc"),
        run: {
          kind: "view",
          parts: [
            { name: "note", props: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
            { name: "box", props: { type: "object" }, children: true },
          ],
        },
      },
    ],
    resources: [
      { uri: "ui://app-mcp/form/abc", name: "app-mcp form", text: html("form") },
      { uri: "ui://app-mcp/chart/abc", name: "app-mcp chart", text: html("chart") },
      { uri: `ui://app-mcp/c/rating/${ratingRef}`, name: "app-mcp rating", text: html(`rating ${ratingRef}`) },
      { uri: "ui://app-mcp/view/abc", name: "app-mcp view", text: html("view") },
    ],
    lines: { "rating/1": { uri: "ui://app-mcp/c/rating/1", name: "app-mcp rating", text: html("rating 1") } },
    prompts: [
      {
        name: "add_item",
        title: "Add item",
        description: "The user wants to add an item.",
        arguments: [{ name: "item", description: "What to add", required: false }],
        instructions: "Show a form with the name and submit to create_item.",
      },
    ],
    ...overrides,
  };
}

/** app-mcp's static files: the manifest at /e/acme/prod.json, with an ETag per revision. */
let current: EnvironmentManifest;
let requests: { ifNoneMatch?: string; status: number }[] = [];
let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    const etag = `"${current.revision}"`;
    const ifNoneMatch = req.headers["if-none-match"];
    if (req.url !== "/e/acme/prod.json") {
      requests.push({ status: 404 });
      return void res.writeHead(404).end();
    }
    if (ifNoneMatch === etag) {
      requests.push({ ifNoneMatch, status: 304 });
      return void res.writeHead(304, { etag }).end();
    }
    requests.push({ ifNoneMatch, status: 200 });
    res.writeHead(200, { "content-type": "application/json", etag }).end(JSON.stringify(current));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/e/acme/prod.json`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const opened: AppMcpClient[] = [];
beforeEach(() => {
  current = manifest();
  requests = [];
  opened.splice(0).forEach((c) => c.close());
});

function connect(options: { refreshSeconds?: number; url?: string } = {}): AppMcpClient {
  const appMcp = connectAppMcp({ url, refreshSeconds: 0, logger: { warn: () => {} }, ...options });
  opened.push(appMcp);
  return appMcp;
}

/** The company's own server: its data tool plus app-mcp's, as a host sees it. */
async function companyServer(appMcp: AppMcpClient, watch = false) {
  await appMcp.ready();
  const mcp = new McpServer({ name: "acme", version: "1.0.0" }, { instructions: appMcp.instructions() });
  mcp.registerTool("search_customers", { description: "Search customers.", inputSchema: z.object({ query: z.string() }) }, async () => ({
    content: [{ type: "text", text: "[]" }],
  }));
  const handle = await mountAppMcp(mcp, { appMcp, watch });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "host", version: "1.0.0" });
  await Promise.all([mcp.connect(b), client.connect(a)]);
  return { client, handle };
}

const text = (result: { content?: unknown }) => (result.content as { text: string }[])[0]!.text;

const form = {
  title: "New order",
  fields: [
    { name: "customer", label: "Customer", type: "resource_select", source: { toolName: "search_customers", labelPath: "name" } },
    { name: "notes", label: "Notes", type: "textarea" },
  ],
  submit: { toolName: "create_order" },
};

describe("connectAppMcp", () => {
  it("reads the manifest once ready, with its revision and instructions", async () => {
    const appMcp = connect();
    await appMcp.ready();
    expect(appMcp.revision()).toBe(1);
    expect(appMcp.instructions()).toBe("Help with orders.");
    expect(appMcp.manifest()?.tools.map((t) => t.name)).toEqual(["render_form", "render_chart", "render_rating", "render_view"]);
    expect(requests).toEqual([{ ifNoneMatch: undefined, status: 200 }]);
  });

  it("sends the ETag it has, so an unchanged manifest comes back empty", async () => {
    const appMcp = connect();
    await appMcp.ready();
    const changed = vi.fn();
    appMcp.onChange(changed);
    await appMcp.refresh();
    expect(requests.at(-1)).toEqual({ ifNoneMatch: '"1"', status: 304 });
    expect(changed).not.toHaveBeenCalled();
    expect(appMcp.revision()).toBe(1);

    current = manifest({ revision: 2 });
    await appMcp.refresh();
    expect(requests.at(-1)).toEqual({ ifNoneMatch: '"1"', status: 200 });
    expect(appMcp.revision()).toBe(2);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("does nothing on refresh(atLeast) when it already has that revision", async () => {
    const appMcp = connect();
    await appMcp.ready();
    await appMcp.refresh(1);
    expect(requests).toHaveLength(1);
    await appMcp.refresh(2);
    expect(requests).toHaveLength(2);
  });

  it("keeps the last copy when the manifest can't be read, and rejects what isn't a manifest", async () => {
    const warn = vi.fn();
    const missing = connectAppMcp({ url: url.replace("prod", "nope"), refreshSeconds: 0, logger: { warn } });
    opened.push(missing);
    await missing.ready();
    expect(missing.manifest()).toBeUndefined();
    expect(String(warn.mock.calls[0]![0])).toContain("HTTP 404");

    const appMcp = connectAppMcp({ url, refreshSeconds: 0, logger: { warn } });
    opened.push(appMcp);
    await appMcp.ready();
    current = { ...manifest({ revision: 2 }), format: 99 } as unknown as EnvironmentManifest;
    await appMcp.refresh();
    expect(appMcp.revision()).toBe(1);
    expect(String(warn.mock.calls.at(-1)![0])).toContain("is not an app-mcp environment manifest");
  });

  it("checks an old copy in the background when its tools are used", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const appMcp = connect({ refreshSeconds: 60 });
      await appMcp.ready();
      appMcp.used();
      expect(requests).toHaveLength(1);
      vi.setSystemTime(Date.now() + 61_000);
      current = manifest({ revision: 2 });
      appMcp.used();
      await vi.waitFor(() => expect(appMcp.revision()).toBe(2));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("mountAppMcp", () => {
  it("registers the manifest's tools, documents and prompts next to the server's own tools", async () => {
    const { client, handle } = await companyServer(connect());
    expect(handle.tools()).toEqual(["render_form", "render_chart", "render_rating", "render_view"]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["render_chart", "render_form", "render_rating", "render_view", "search_customers"]);
    const rating = tools.find((t) => t.name === "render_rating")!;
    expect(rating).toMatchObject({ title: "Rating", description: "Ask the user to rate something." });
    expect(rating._meta?.ui).toEqual({ resourceUri: "ui://app-mcp/c/rating/2" });
    expect(rating.inputSchema).toMatchObject({ properties: { question: { type: "string" } }, required: ["question"] });

    const resources = (await client.listResources()).resources.map((r) => r.uri);
    expect(resources).toEqual(expect.arrayContaining(["ui://app-mcp/form/abc", "ui://app-mcp/c/rating/2", "ui://app-mcp/view/abc"]));
    const doc = (await client.readResource({ uri: "ui://app-mcp/c/rating/2" })).contents[0];
    expect(doc).toMatchObject({ mimeType: "text/html;profile=mcp-app", text: html("rating 2") });
    expect(client.getInstructions()).toBe("Help with orders.");
  });

  it("serves older component lines through the line template, and nothing it doesn't have", async () => {
    const { client } = await companyServer(connect());
    expect((await client.readResource({ uri: "ui://app-mcp/c/rating/1" })).contents[0]).toMatchObject({ text: html("rating 1") });
    await expect(client.readResource({ uri: "ui://app-mcp/c/rating/9" })).rejects.toThrow();
  });

  it("turns workflows with params into prompts", async () => {
    const { client } = await companyServer(connect());
    expect((await client.listPrompts()).prompts).toEqual([
      expect.objectContaining({
        name: "add_item",
        title: "Add item",
        arguments: [{ name: "item", description: "What to add", required: false }],
      }),
    ]);
    const prompt = await client.getPrompt({ name: "add_item", arguments: { item: "Chair" } });
    expect((prompt.messages[0]!.content as { text: string }).text).toBe(
      "Show a form with the name and submit to create_item.\n\nitem: Chair",
    );
  });

  it("runs render_form here: a fresh render id, the theme, data tools allowed", async () => {
    const { client } = await companyServer(connect());
    const result = await client.callTool({ name: "render_form", arguments: form });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toBe(
      'Showing form "New order" (2 fields). When the user submits, the form calls create_order and you receive the submitted values and result in context.',
    );
    const id = result._meta?.[VIEW_ID_META_KEY];
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.structuredContent).toEqual({ [VIEW_CONTENT_KEY]: { id } });
    expect(result._meta?.[THEME_META_KEY]).toEqual({ light: { primary: "#16a34a" } });
    expect(result._meta).not.toHaveProperty(NO_DATA_TOOLS_META_KEY);
    const again = await client.callTool({ name: "render_form", arguments: form });
    expect(again._meta?.[VIEW_ID_META_KEY]).not.toBe(id);
  });

  it("runs a component tool and checks its arguments against the props schema", async () => {
    const { client } = await companyServer(connect());
    const result = await client.callTool({ name: "render_rating", arguments: { question: "How was it?" } });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toBe("Showing Rating.");
    expect(result.structuredContent).toEqual({ [VIEW_CONTENT_KEY]: { id: result._meta?.[VIEW_ID_META_KEY] } });

    const bad = await client.callTool({ name: "render_rating", arguments: { question: 5 } });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain("question");
  });

  it("tells the model what's wrong with invalid form and chart arguments", async () => {
    const { client } = await companyServer(connect());
    const formResult = await client.callTool({ name: "render_form", arguments: { fields: [] } });
    expect(formResult.isError).toBe(true);
    expect(text(formResult)).toMatch(/fields/);
    const chart = await client.callTool({ name: "render_chart", arguments: { type: "radar", data: { rows: [] } } });
    expect(chart.isError).toBe(true);
    expect(text(chart)).toMatch(/type/);
  });

  it("checks render_view against the parts, and renders a valid page", async () => {
    const { client } = await companyServer(connect());
    const ok = await client.callTool({
      name: "render_view",
      arguments: { title: "Order", parts: [{ component: "box", children: [{ component: "note", props: { text: "hi" } }] }] },
    });
    expect(ok.isError).toBeFalsy();
    expect(text(ok)).toBe('Showing view "Order" (box).');

    const bad = await client.callTool({
      name: "render_view",
      arguments: {
        parts: [
          { component: "html", props: {} },
          { component: "note", props: {} },
        ],
      },
    });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain('there is no part "html"');
    expect(text(bad)).toMatch(/parts\[1\] \(note\) props: .*text/);
  });

  it("rejects tool-backed forms and charts when the manifest has no data tools, and flags results", async () => {
    current = manifest({ dataTools: false });
    const { client } = await companyServer(connect());
    const rejected = await client.callTool({ name: "render_form", arguments: form });
    expect(rejected.isError).toBe(true);
    expect(text(rejected)).toContain('field "customer" (search_customers), submit (create_order)');
    const sourced = await client.callTool({
      name: "render_chart",
      arguments: { type: "line", data: { source: { toolName: "get_revenue" } } },
    });
    expect(sourced.isError).toBe(true);
    expect(text(sourced)).toContain("data.source (get_revenue)");

    const inline = await client.callTool({ name: "render_form", arguments: { fields: [form.fields[1]] } });
    expect(inline.isError).toBeFalsy();
    expect(inline._meta?.[NO_DATA_TOOLS_META_KEY]).toBe(true);
  });

  it("with watch, picks up a new revision and sends list_changed", async () => {
    const appMcp = connect();
    const { client, handle } = await companyServer(appMcp, true);
    const tools = vi.fn();
    const resources = vi.fn();
    const prompts = vi.fn();
    client.setNotificationHandler("notifications/tools/list_changed", tools);
    client.setNotificationHandler("notifications/resources/list_changed", resources);
    client.setNotificationHandler("notifications/prompts/list_changed", prompts);

    // A new rating line: the tool points at a new document and the old one stays readable.
    current = manifest({ revision: 2, prompts: [] }, "3");
    await appMcp.refresh();
    await vi.waitFor(() => expect(tools).toHaveBeenCalled());
    await vi.waitFor(() => expect(resources).toHaveBeenCalled());
    await vi.waitFor(() => expect(prompts).toHaveBeenCalled());
    const rating = (await client.listTools()).tools.find((t) => t.name === "render_rating")!;
    expect(rating._meta?.ui).toEqual({ resourceUri: "ui://app-mcp/c/rating/3" });
    expect((await client.readResource({ uri: "ui://app-mcp/c/rating/3" })).contents[0]).toMatchObject({ text: html("rating 3") });
    expect((await client.listPrompts()).prompts).toEqual([]);

    // Stopped watching: later changes don't reach this server.
    handle.close();
    current = manifest({ revision: 3, tools: [] });
    await appMcp.refresh();
    expect(appMcp.revision()).toBe(3);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("render_rating");
  });

  it("without watch, keeps the tools it mounted", async () => {
    const appMcp = connect();
    const { client } = await companyServer(appMcp);
    current = manifest({ revision: 2, tools: [] });
    await appMcp.refresh();
    expect(appMcp.revision()).toBe(2);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("render_form");
  });

  it("mounts nothing while the manifest can't be read", async () => {
    const appMcp = connect({ url: url.replace("prod", "nope") });
    const { client, handle } = await companyServer(appMcp);
    expect(handle.tools()).toEqual([]);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["search_customers"]);
  });
});
