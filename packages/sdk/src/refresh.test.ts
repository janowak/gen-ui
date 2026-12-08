import { MANIFEST_FORMAT, type EnvironmentManifest } from "@app-mcp/format";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectAppMcp, mountAppMcp, refreshHandler, type AppMcpClient } from "./index.js";

/** A manifest with one component tool, whose description tells revisions apart. */
const manifest = (revision: number): EnvironmentManifest => ({
  format: MANIFEST_FORMAT,
  environment: "prod",
  revision,
  theme: null,
  dataTools: true,
  tools: [
    {
      name: "render_rating",
      description: `Ask for a rating (revision ${revision}).`,
      inputSchema: { type: "object", properties: { question: { type: "string" } } },
      _meta: { ui: { resourceUri: "ui://app-mcp/c/rating/1" } },
      run: { kind: "component", title: "Rating" },
    },
  ],
  resources: [{ uri: "ui://app-mcp/c/rating/1", name: "app-mcp rating", text: "<p>rating</p>" }],
  lines: {},
  prompts: [],
});

/** app-mcp's manifest file behind an injected fetch: answers 304 to its current ETag and counts requests. */
function hosted() {
  const state = { revision: 1, requests: 0 };
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    state.requests++;
    const etag = `"${state.revision}"`;
    if (new Headers(init?.headers).get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
    return Response.json(manifest(state.revision), { headers: { etag } });
  };
  return { state, fetch };
}

const clients: AppMcpClient[] = [];
afterEach(() => clients.splice(0).forEach((c) => c.close()));

function connect(fetch: typeof globalThis.fetch, refreshSeconds = 0): AppMcpClient {
  const appMcp = connectAppMcp({ url: "https://assets.test/e/acme/prod.json", refreshSeconds, fetch, logger: { warn: () => {} } });
  clients.push(appMcp);
  return appMcp;
}

/** The company's own server with app-mcp's tools, as a host sees it. */
async function companyServer(appMcp: AppMcpClient) {
  const server = new McpServer({ name: "acme", version: "1.0.0" });
  await mountAppMcp(server, { appMcp, watch: true });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "host", version: "1.0.0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  const notified = vi.fn();
  client.setNotificationHandler("notifications/tools/list_changed", notified);
  return { client, notified };
}

const ratingDescription = async (client: Client) => (await client.listTools()).tools.find((t) => t.name === "render_rating")?.description;

describe("refresh", () => {
  it("reads the manifest again only when it changed", async () => {
    const { state, fetch } = hosted();
    const appMcp = connect(fetch);
    await appMcp.ready();
    expect(appMcp.revision()).toBe(1);

    await appMcp.refresh();
    expect(state.requests).toBe(2); // a 304
    expect(appMcp.revision()).toBe(1);

    state.revision = 2;
    await appMcp.refresh();
    expect(appMcp.revision()).toBe(2);
  });

  it("shares one check between concurrent calls, and runs one more after a call that came in during it", async () => {
    const { state, fetch } = hosted();
    const appMcp = connect(fetch);
    await appMcp.ready();
    state.revision = 2;
    await Promise.all([appMcp.refresh(), appMcp.refresh(), appMcp.refresh()]);
    // The running check, then one queued check for the two calls that came in during it.
    expect(state.requests).toBe(3);
    expect(appMcp.revision()).toBe(2);
  });

  it("checks an old copy in the background when app-mcp's tools are used", async () => {
    const { state, fetch } = hosted();
    const appMcp = connect(fetch, 0.05);
    const { client, notified } = await companyServer(appMcp);
    const before = await ratingDescription(client);

    state.revision = 2;
    await new Promise((resolve) => setTimeout(resolve, 80));
    // Answered from the copy at once; the check runs after it.
    const result = await client.callTool({ name: "render_rating", arguments: { question: "How was it?" } });
    expect(result.isError).toBeFalsy();
    await vi.waitFor(() => expect(notified).toHaveBeenCalled());
    expect(await ratingDescription(client)).not.toBe(before);
  });

  it("updates a watching server right away when app-mcp calls its refresh endpoint", async () => {
    const { state, fetch } = hosted();
    const appMcp = connect(fetch);
    const { client, notified } = await companyServer(appMcp);
    expect(await ratingDescription(client)).toBe("Ask for a rating (revision 1).");

    state.revision = 2;
    const handle = refreshHandler(appMcp);
    const res = await handle(
      new Request("http://acme.test/app-mcp/refresh", {
        method: "POST",
        body: JSON.stringify({ type: "app-mcp.refresh", environment: "prod", revision: 2 }),
      }),
    );
    expect(res.status).toBe(202);
    await vi.waitFor(() => expect(notified).toHaveBeenCalled());
    expect(await ratingDescription(client)).toBe("Ask for a rating (revision 2).");
  });

  it("ignores refresh calls for a revision it already has, and anything but POST", async () => {
    const { state, fetch } = hosted();
    const appMcp = connect(fetch);
    await appMcp.ready();
    const handle = refreshHandler(appMcp);
    const post = (body: unknown) => handle(new Request("http://acme.test/app-mcp/refresh", { method: "POST", body: JSON.stringify(body) }));

    const before = state.requests;
    const res = await post({ type: "app-mcp.refresh", environment: "prod", revision: appMcp.revision() });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ revision: 1 });
    expect(state.requests).toBe(before);
    expect((await handle(new Request("http://acme.test/app-mcp/refresh"))).status).toBe(405);

    // No body or no revision: check anyway.
    await handle(new Request("http://acme.test/app-mcp/refresh", { method: "POST" }));
    await vi.waitFor(() => expect(state.requests).toBe(before + 1));
    await post({ revision: 2 });
    await vi.waitFor(() => expect(state.requests).toBe(before + 2));
  });
});
