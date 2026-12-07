import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serve, type ServerType } from "@hono/node-server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { AddressInfo } from "node:net";
import { MAX_BUNDLE_BYTES } from "@app-mcp/format";
import { createRegistryApp } from "./app.js";
import { loadAssets, testDatabase } from "./testing.js";
import { externalize, pointerKey, type StaticAssetStore } from "./static-assets.js";
import { fileAssetStore } from "./static-assets-node.js";
import { hostViews } from "./views.js";

function memoryStore() {
  const objects = new Map<string, { body: Uint8Array; contentType: string }>();
  const store: StaticAssetStore = {
    async put(key, body, contentType) {
      objects.set(key, { body, contentType });
    },
    async get(key) {
      return objects.get(key);
    },
    async delete(key) {
      objects.delete(key);
    },
  };
  return { store, objects };
}

it("extracts scripts/styles exactly, preserves JSON and adds only the static origin", async () => {
  const { store, objects } = memoryStore();
  const js = 'window.example = "<style>not CSS</style>";';
  const css = "body { color: red; }";
  const html = `<html><head><style media="screen">${css}</style></head><body><script type="application/json">{"data":1}</script><script type="module">${js}</script></body></html>`;
  const hosting = { baseURL: "https://cdn.acme.test/components/", store };
  const result = await externalize(html, hosting);
  expect(result.html).toContain('<script type="application/json">{"data":1}</script>');
  expect(result.html).toContain('rel="stylesheet"');
  expect(result.html).toContain('media="screen"');
  expect(result.html).toContain('type="module"');
  expect(result.html).toContain("https://cdn.acme.test/components/");
  expect([...objects.values()].map((o) => new TextDecoder().decode(o.body)).sort()).toEqual([js, css].sort());
  expect(result._meta).toEqual({ ui: { csp: { resourceDomains: ["https://cdn.acme.test"] } } });
  expect(await externalize(html, hosting)).toEqual(result);
  expect(objects.size).toBe(2);
});

it("publishes local files atomically under concurrent writes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "app-mcp-assets-"));
  try {
    const store = fileAssetStore(directory);
    const key = `${"a".repeat(64)}.js`;
    const data = new TextEncoder().encode("x".repeat(100_000));
    await Promise.all(Array.from({ length: 5 }, () => store.put(key, data, "text/javascript")));
    expect(new Uint8Array((await store.get(key))!.body)).toEqual(data);
    await expect(store.get("../secret")).rejects.toThrow("Invalid asset key");

    // A pointer is the one kind of key that is overwritten, and deleted with its environment.
    const pointer = pointerKey("0b9f3c52-8a51-4c0e-9a57-1f2f4a6f0c11", "prod", "rating", 1);
    await store.put(pointer, new TextEncoder().encode("first"), "text/javascript");
    await store.put(pointer, new TextEncoder().encode("second"), "text/javascript");
    expect(new TextDecoder().decode((await store.get(pointer))!.body)).toBe("second");
    await store.delete(pointer);
    expect(await store.get(pointer)).toBeUndefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("static publishing and MCP resources", () => {
  let server: ServerType;
  let base: string;
  let workspace: string;
  let token: string;
  let instance: ReturnType<typeof createRegistryApp>;
  const { store: assetStore, objects } = memoryStore();
  let failWrites: "all" | "pointers" | undefined;
  const storage: StaticAssetStore = {
    async put(key, ...rest) {
      if (failWrites === "all" || (failWrites === "pointers" && key.startsWith("p/"))) throw new Error("Storage unavailable");
      await assetStore.put(key, ...rest);
    },
    get: assetStore.get,
    delete: assetStore.delete,
  };
  const staticHosting = { baseURL: "https://assets.app-mcp.com/assets/", store: storage };
  const CSP = { ui: { csp: { resourceDomains: ["https://assets.app-mcp.com"] } } };
  const manifest = { name: "static_test", description: "Test", props: { type: "object", properties: { label: { type: "string" } } } };
  const large = `<html><head><style>body{color:red}</style></head><body><script type="module">window.large = "${"x".repeat(MAX_BUNDLE_BYTES + 1)}";</script></body></html>`;
  const build = (label: string) =>
    `<html><body><div id="${label}"></div><script type="module">window.build = "${label}";</script></body></html>`;
  const publish = (source: string, extra: Record<string, unknown> = {}, props: Record<string, unknown> = manifest.props) =>
    instance.app.request("/v1/components", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ manifest: { ...manifest, props }, html: source, ...extra }),
    });
  const pointerPath = (line: number, environment = "prod") => `/assets/${pointerKey(workspace, environment, "static_test", line)}`;
  /** What a pointer writes into the view: the line's current document. */
  async function pointed(line: number, environment = "prod"): Promise<string> {
    const response = await instance.app.request(pointerPath(line, environment));
    expect(response.status).toBe(200);
    const script = await response.text();
    const written = /^document\.open\(\);document\.write\((.*)\);document\.close\(\);\n$/s.exec(script);
    expect(written).not.toBeNull();
    return JSON.parse(written![1]!) as string;
  }
  async function host<T>(run: (client: Client) => Promise<T>, path = "/w/static/mcp"): Promise<T> {
    const client = new Client({ name: "host", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}${path}`)));
    try {
      return await run(client);
    } finally {
      await client.close();
    }
  }
  const lineDocument = (line: number, path?: string) =>
    host(async (client) => (await client.readResource({ uri: `ui://app-mcp/c/static_test/${line}` })).contents[0]!, path);

  beforeAll(async () => {
    const assets = await hostViews(await loadAssets(), staticHosting);
    instance = createRegistryApp(await testDatabase(), { assets, staticHosting, baseURL: "https://api.app-mcp.com" });
    workspace = await instance.store.createWorkspace("static");
    token = await instance.store.createToken(workspace, "publish", "ci");
    server = serve({ fetch: instance.app.fetch, port: 0 });
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server?.close());

  it("accepts a component beyond the row limit: its scripts and styles become immutable files", async () => {
    const response = await publish(large);
    expect(response.status).toBe(201);
    const result = (await response.json()) as { hash: string; version: string };
    expect(result.version).toBe("1.1");
    const resource = await instance.store.resource(workspace, result.hash);
    expect(resource!.html.length).toBeLessThan(1000);
    expect(resource!._meta).toEqual(CSP);
    const assetURL = /src="([^"]+)"/.exec(resource!.html)![1]!;
    const asset = await instance.app.request(new URL(assetURL).pathname);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect(asset.headers.get("access-control-allow-origin")).toBe("*");
    expect(asset.headers.get("set-cookie")).toBeNull();
    expect((await asset.text()).length).toBeGreaterThan(MAX_BUNDLE_BYTES);
    // The same build again is compared as it was built, before its scripts moved out.
    expect(await (await publish(large)).json()).toMatchObject({ version: "1.1", created: false });
  });

  it("gives hosts a loader that is the same for every revision of a line; the pointer switches the build", async () => {
    const loader = await lineDocument(1);
    expect(loader.text).toBe(
      `<!doctype html><html><head><meta charset="utf-8"><script src="https://assets.app-mcp.com${pointerPath(1)}" crossorigin="anonymous"></script></head><body></body></html>`,
    );
    expect(loader._meta).toEqual(CSP);

    const pointer = await instance.app.request(pointerPath(1));
    expect(pointer.headers.get("cache-control")).toBe("public, max-age=60");
    expect(pointer.headers.get("content-type")).toContain("text/javascript");
    expect(pointer.headers.get("access-control-allow-origin")).toBe("*");
    const first = await pointed(1);
    expect(first).toContain("https://assets.app-mcp.com/assets/");
    expect(first).toContain('rel="stylesheet"');

    // A compatible build: hosts get the very same document, and the pointer now writes the new build.
    expect(await (await publish(build("b"))).json()).toMatchObject({ version: "1.2", opened: false });
    expect(await lineDocument(1)).toEqual(loader);
    const second = await pointed(1);
    expect(second).toContain('<div id="b">');
    expect(second).not.toBe(first);
    // Its script is a content-addressed file with an integrity check, as before.
    const script = /src="https:\/\/assets\.app-mcp\.com(\/assets\/[a-f0-9]{64}\.js)"[^>]*integrity="sha256-/.exec(second);
    expect(await (await instance.app.request(script![1]!)).text()).toBe('window.build = "b";');
  });

  it("gives a new line its own loader and pointer, and leaves the old line's alone", async () => {
    const before = await pointed(1);
    const breaking = { type: "object", properties: { title: { type: "string" } }, required: ["title"] };
    expect(await (await publish(build("c"), {}, breaking)).json()).toMatchObject({ version: "2.1", opened: true });
    expect((await lineDocument(2)).text).toContain(pointerPath(2));
    expect(await pointed(2)).toContain('<div id="c">');
    expect(await pointed(1)).toBe(before);

    // A fix published to line 1 reaches its messages through line 1's pointer.
    expect(await (await publish(build("b2"), { line: 1 })).json()).toMatchObject({ version: "1.3" });
    expect(await pointed(1)).toContain('<div id="b2">');
    expect(await pointed(2)).toContain('<div id="c">');
  });

  it("keeps pointers apart per environment, and deletes them with it", async () => {
    await instance.store.createEnvironment(workspace, "staging");
    await instance.store.deployVersion(workspace, "static_test", "1.2", "staging");
    expect((await lineDocument(1, "/w/static/staging/mcp")).text).toContain(pointerPath(1, "staging"));
    expect(await pointed(1, "staging")).toContain('<div id="b">');
    expect(await pointed(1)).toContain('<div id="b2">');
    await instance.store.deleteEnvironment(workspace, "staging");
    expect((await instance.app.request(pointerPath(1, "staging"))).status).toBe(404);
  });

  it("keeps CSP on the built-in views", async () => {
    await host(async (client) => {
      const tools = (await client.listTools()).tools;
      for (const name of ["render_form", "render_chart"]) {
        const uri = (tools.find((t) => t.name === name)!._meta!.ui as { resourceUri: string }).resourceUri;
        const content = (await client.readResource({ uri })).contents[0]!;
        expect(content._meta).toEqual(CSP);
        expect(content.text).toContain("https://assets.app-mcp.com/assets/");
      }
    });
  });

  it("exposes only assets and pointers on a dedicated asset hostname", async () => {
    expect((await instance.app.request("https://assets.app-mcp.com/health")).status).toBe(404);
    expect((await instance.app.request("https://assets.app-mcp.com/v1/components")).status).toBe(404);
    expect((await instance.app.request(`https://assets.app-mcp.com${pointerPath(1)}`)).status).toBe(200);
    expect((await instance.app.request("/assets/not-a-hash.js")).status).toBe(404);
    expect((await instance.app.request(`/assets/p/${workspace}/prod/static_test/1.json`)).status).toBe(404);
    expect((await instance.app.request(`/assets/p/${workspace}/prod/static_test/x.js`)).status).toBe(404);
  });

  it("does not publish a version when an asset write fails", async () => {
    const before = await instance.store.catalog(workspace, "prod");
    const versions = (await instance.store.listComponents(workspace))[0]!.versions;
    failWrites = "all";
    try {
      expect((await publish(build("d"))).status).toBe(500);
    } finally {
      failWrites = undefined;
    }
    expect((await instance.store.catalog(workspace, "prod")).components).toEqual(before.components);
    expect((await instance.store.listComponents(workspace))[0]!.versions).toEqual(versions);
    expect(objects.size).toBeGreaterThan(0);
  });

  it("finishes a publish whose pointer write failed when it is run again", async () => {
    const stale = await pointed(2);
    failWrites = "pointers";
    try {
      expect(
        (await publish(build("e"), {}, { type: "object", properties: { title: { type: "string" } }, required: ["title"] })).status,
      ).toBe(500);
    } finally {
      failWrites = undefined;
    }
    // The version is published and the catalog points at it, but views still load the old build.
    expect((await instance.store.catalog(workspace, "prod")).components[0]!.version).toBe("2.2");
    expect(await pointed(2)).toBe(stale);
    const again = await publish(build("e"), {}, { type: "object", properties: { title: { type: "string" } }, required: ["title"] });
    expect(await again.json()).toMatchObject({ version: "2.2", created: false });
    expect(await pointed(2)).toContain('<div id="e">');
  });
});

describe("parts and render_view", () => {
  let server: ServerType;
  let base: string;
  let workspace: string;
  let token: string;
  let instance: ReturnType<typeof createRegistryApp>;
  const { store } = memoryStore();
  const staticHosting = { baseURL: "https://assets.app-mcp.com/assets/", store };
  const note = {
    name: "note",
    description: "A short note.",
    surfaces: ["part"],
    props: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    // File names on the publisher's disk: the registry keeps asset keys instead.
    part: { js: "part.js", css: "part.css" },
  };
  const publish = (body: Record<string, unknown>) =>
    instance.app.request("/v1/components", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const viewPointer = () => `/assets/${pointerKey(workspace, "prod", "view", 1)}`;
  /** The page the view pointer writes: its part table and import map. */
  async function page() {
    const script = await (await instance.app.request(viewPointer())).text();
    const html = JSON.parse(/^document\.open\(\);document\.write\((.*)\);document\.close\(\);\n$/s.exec(script)![1]!) as string;
    return {
      parts: JSON.parse(/id="app-mcp-parts">(.*?)<\/script>/.exec(html)![1]!) as Record<string, { js: string; css?: string }>,
      imports: (JSON.parse(/<script type="importmap">(.*?)<\/script>/.exec(html)![1]!) as { imports: Record<string, string> }).imports,
    };
  }
  async function host<T>(run: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client({ name: "host", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/w/parts/mcp`)));
    try {
      return await run(client);
    } finally {
      await client.close();
    }
  }
  const path = (url: string) => new URL(url).pathname;

  beforeAll(async () => {
    const assets = await hostViews(await loadAssets(), staticHosting);
    instance = createRegistryApp(await testDatabase(), { assets, staticHosting, baseURL: "https://api.app-mcp.com" });
    workspace = await instance.store.createWorkspace("parts");
    token = await instance.store.createToken(workspace, "publish", "ci");
    server = serve({ fetch: instance.app.fetch, port: 0 });
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server?.close());

  it("publishes a component that is only a part: its files become assets, and it gets no tool of its own", async () => {
    const response = await publish({ manifest: note, part: { js: "export default 1;", css: ".note{}" } });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ version: "1.1" });
    // The same files again are the same version, as for pages.
    expect(await (await publish({ manifest: note, part: { js: "export default 1;", css: ".note{}" } })).json()).toMatchObject({
      created: false,
    });

    const { parts, imports } = await page();
    expect(Object.keys(parts)).toEqual(["note"]);
    expect(parts.note!.js).toMatch(/^https:\/\/assets\.app-mcp\.com\/assets\/[a-f0-9]{64}\.js$/);
    const js = await instance.app.request(path(parts.note!.js));
    expect(await js.text()).toBe("export default 1;");
    expect(js.headers.get("cache-control")).toContain("immutable");
    expect((await instance.app.request(path(parts.note!.css!))).headers.get("content-type")).toContain("text/css");
    // What parts share is served once, from the view runtime's own directory.
    expect(imports.react).toMatch(/\/assets\/v\/[a-f0-9]{16}\/react\.js$/);
    expect(await (await instance.app.request(path(imports.react!))).text()).toContain("useState");

    await host(async (client) => {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain("render_view");
      expect(names).not.toContain("render_note");
    });
    // The catalog keeps asset keys, not the publisher's file names.
    expect((await instance.store.catalog(workspace, "prod")).components[0]!.manifest).not.toHaveProperty("part");
  });

  it("gives hosts one view page that never changes; its pointer follows what the environment serves", async () => {
    const document = () =>
      host(async (client) => {
        const tool = (await client.listTools()).tools.find((t) => t.name === "render_view")!;
        return (await client.readResource({ uri: (tool._meta!.ui as { resourceUri: string }).resourceUri })).contents[0]!;
      });
    const before = await document();
    expect(before.text).toContain(`https://assets.app-mcp.com${viewPointer()}`);
    expect(before._meta).toEqual({
      ui: { csp: { resourceDomains: ["https://assets.app-mcp.com"], connectDomains: ["https://assets.app-mcp.com"] } },
    });
    const first = (await page()).parts.note!.js;

    expect(await (await publish({ manifest: note, part: { js: "export default 2;" } })).json()).toMatchObject({ version: "1.2" });
    expect(await document()).toEqual(before);
    const { parts } = await page();
    expect(parts.note!.js).not.toBe(first);
    expect(parts.note).not.toHaveProperty("css");

    // A component with its own tool can be a part too: one publish carries the page and the part.
    const badge = { name: "badge", description: "A badge.", surfaces: ["tool", "part"], props: { type: "object" } };
    const both = await publish({ manifest: badge, html: "<html><body>badge</body></html>", part: { js: "export default 3;" } });
    expect(both.status).toBe(201);
    expect(Object.keys((await page()).parts)).toEqual(["badge", "note"]);
    await host(async (client) => expect((await client.listTools()).tools.map((t) => t.name)).toContain("render_badge"));
  });

  it("checks a view against the parts the environment serves", async () => {
    await host(async (client) => {
      expect(
        (await client.callTool({ name: "render_view", arguments: { parts: [{ component: "note", props: { text: "hi" } }] } })).isError,
      ).toBeFalsy();
      const bad = await client.callTool({ name: "render_view", arguments: { parts: [{ component: "gone" }] } });
      expect((bad.content as { text: string }[])[0]!.text).toContain('there is no part "gone". Parts: badge, note.');
    });
  });

  it("drops render_view and the pointer when the last part leaves the environment", async () => {
    await instance.store.removeComponent(workspace, "badge", "prod");
    expect(Object.keys((await page()).parts)).toEqual(["note"]);
    await instance.store.removeComponent(workspace, "note", "prod");
    expect((await instance.app.request(viewPointer())).status).toBe(404);
    await host(async (client) => expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("render_view"));
  });

  it("refuses a part without its module, a page-less tool, and parts where files can't be served", async () => {
    expect((await publish({ manifest: note })).status).toBe(400);
    expect((await publish({ manifest: { ...note, surfaces: ["tool", "part"] }, part: { js: "x" } })).status).toBe(400);
    expect((await publish({ manifest: { ...note, name: "view" }, part: { js: "x" } })).status).toBe(400);

    const plain = createRegistryApp(await testDatabase(), { assets: await loadAssets() });
    const id = await plain.store.createWorkspace("plain");
    const response = await plain.app.request("/v1/components", {
      method: "POST",
      headers: { authorization: `Bearer ${await plain.store.createToken(id, "publish", "ci")}`, "content-type": "application/json" },
      body: JSON.stringify({ manifest: note, part: { js: "x" } }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("can't serve parts") });
  });
});
