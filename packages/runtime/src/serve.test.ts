import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectAppMcp, mountAppMcp as mountSdk } from "@app-mcp/sdk";
import { NO_DATA_TOOLS_META_KEY, type EnvironmentManifest } from "@app-mcp/format";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startServe, type Served } from "./serve.js";

const manifest = {
  name: "rating",
  description: "Ask the user to rate something.",
  props: { type: "object", properties: { question: { type: "string" } } },
};

describe("startServe", () => {
  let dir: string;
  let served: Served | undefined;
  const clients: Client[] = [];
  const logs: string[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-mcp-serve-"));
    logs.length = 0;
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await served?.close();
    served = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  const write = async (path: string, content: unknown) => {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), typeof content === "string" ? content : JSON.stringify(content));
  };
  const component = async (version: string) => {
    await write("rating/dist/app-mcp.component.json", { ...manifest, bundle: "index.html" });
    await write("rating/dist/index.html", `<p>rating ${version}</p>`);
  };
  const start = async (options: Partial<Parameters<typeof startServe>[0]> = {}) => {
    served = await startServe({ dirs: [join(dir, "rating")], port: 0, log: (line) => logs.push(line), ...options });
    return served;
  };
  const connect = async (url: string) => {
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    clients.push(client);
    return client;
  };
  const manifestUrl = (url: string) => url.replace(/\/mcp$/, "/manifest.json");
  const uriOf = async (client: Client, tool: string) =>
    ((await client.listTools()).tools.find((t) => t.name === tool)?._meta?.ui as { resourceUri: string } | undefined)?.resourceUri;
  const submitForm = { title: "Signup", fields: [{ name: "email", label: "Email", type: "email" }], submit: { toolName: "create_signup" } };

  it("serves built-in views and local components at /mcp, rendering only: no data tools", async () => {
    await component("1.0.0");
    const { url } = await start();
    const client = await connect(url!);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["render_chart", "render_form", "render_rating"]);
    const uri = (await uriOf(client, "render_rating"))!;
    expect((await client.readResource({ uri })).contents[0]).toMatchObject({ text: "<p>rating 1.0.0</p>" });

    const direct = await client.callTool({ name: "render_form", arguments: submitForm });
    expect(direct.isError).toBe(true);
    expect((direct.content as { text: string }[])[0]!.text).toContain("no data tools");
    const inline = await client.callTool({ name: "render_form", arguments: { fields: submitForm.fields } });
    expect(inline.isError).toBeFalsy();
    expect(inline._meta?.[NO_DATA_TOOLS_META_KEY]).toBe(true);
  });

  it("serves /manifest.json with data tools on, for @app-mcp/sdk on the developer's own server", async () => {
    await component("1.0.0");
    const { url } = await start();
    const response = await fetch(manifestUrl(url!));
    expect(response.headers.get("cache-control")).toBe("no-cache");
    const manifest = (await response.json()) as EnvironmentManifest;
    expect(manifest).toMatchObject({ environment: "prod", revision: 1, dataTools: true });
    expect(manifest.tools.map((t) => t.name)).toEqual(["render_form", "render_chart", "render_rating"]);

    const appMcp = connectAppMcp({ url: manifestUrl(url!), refreshSeconds: 0 });
    const server = new McpServer({ name: "customer", version: "1.0.0" });
    await mountSdk(server, { appMcp });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(b), client.connect(a)]);
    clients.push(client);
    const result = await client.callTool({ name: "render_form", arguments: submitForm });
    expect(result.isError).toBeFalsy();
    expect(result._meta).not.toHaveProperty(NO_DATA_TOOLS_META_KEY);
    appMcp.close();
  });

  it("reloads on change: new bundle URI, list_changed to connected clients, revision bumped, old version kept", async () => {
    await component("1.0.0");
    const { url } = await start();
    const client = await connect(url!);
    const before = (await uriOf(client, "render_rating"))!;
    const revision = async () => ((await (await fetch(manifestUrl(url!))).json()) as EnvironmentManifest).revision;
    expect(await revision()).toBe(1);

    const changed = new Promise<void>((resolve) => client.setNotificationHandler("notifications/tools/list_changed", () => resolve()));
    await component("1.0.1");
    await changed;
    await expect.poll(() => uriOf(client, "render_rating")).not.toBe(before);
    expect(await revision()).toBe(2);
    expect(logs.some((line) => line.startsWith("rating reloaded"))).toBe(true);
    expect((await client.readResource({ uri: before })).contents[0]).toMatchObject({ text: "<p>rating 1.0.0</p>" });
    // The manifest keeps the old build as a line, so the SDK's server loads it too.
    const manifest = (await (await fetch(manifestUrl(url!))).json()) as EnvironmentManifest;
    expect(Object.values(manifest.lines).map((line) => [line.uri, line.text])).toEqual([[before, "<p>rating 1.0.0</p>"]]);
  });

  it("answers the manifest with an ETag per revision and origin, and 304 when it's unchanged", async () => {
    await component("1.0.0");
    const { url } = await start();
    const first = await fetch(manifestUrl(url!));
    const etag = first.headers.get("etag")!;
    expect(etag).toMatch(/^"1-http:\/\/localhost:\d+"$/);
    const unchanged = await fetch(manifestUrl(url!), { headers: { "if-none-match": etag } });
    expect(unchanged.status).toBe(304);
    expect(await unchanged.text()).toBe("");
    // Views load files from the origin the manifest was read at, so another origin is another manifest.
    expect((await fetch(manifestUrl(url!).replace("localhost", "127.0.0.1"), { headers: { "if-none-match": etag } })).status).toBe(200);

    await component("1.0.1");
    await expect.poll(() => served!.catalog.revision(), { timeout: 3000 }).toBe(2);
    const changed = await fetch(manifestUrl(url!), { headers: { "if-none-match": etag } });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).toMatch(/^"2-/);
  });

  it("refuses other Host names, so a web page can't reach it through DNS rebinding", async () => {
    await component("1.0.0");
    const { url } = await start();
    const response = await served!.mcp.fetch(new Request(url!.replace("localhost", "evil.example"), { method: "POST" }));
    expect(response.status).toBe(403);
  });

  it("keeps serving when a component doesn't load, and picks it up once built", async () => {
    await mkdir(join(dir, "rating"));
    const { url } = await start();
    expect(logs).toEqual([expect.stringContaining("no app-mcp.component.json")]);
    const client = await connect(url!);
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("render_rating");

    await component("1.0.0");
    await expect.poll(async () => (await client.listTools()).tools.map((t) => t.name), { timeout: 3000 }).toContain("render_rating");
  });

  describe("parts", () => {
    const note = {
      name: "note",
      description: "A short note.",
      surfaces: ["part"],
      props: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      part: { js: "part.js", css: "part.css" },
    };
    const box = {
      name: "box",
      description: "A box around other parts.",
      surfaces: ["part"],
      children: true,
      props: { type: "object" },
      part: { js: "part.js" },
    };
    const parts = async () => {
      await write("note/dist/app-mcp.component.json", note);
      await write("note/dist/part.js", "export default {};");
      await write("note/dist/part.css", ".note{}");
      await write("box/dist/app-mcp.component.json", box);
      await write("box/dist/part.js", "export default {};");
      return start({ dirs: [join(dir, "note"), join(dir, "box")] });
    };

    it("offers one render_view tool for all parts, and no tool of their own", async () => {
      const { url } = await parts();
      const client = await connect(url!);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["render_view"]));
      expect(tools.map((t) => t.name)).not.toContain("render_note");
      const description = tools.find((t) => t.name === "render_view")!.description!;
      expect(description).toContain("- note: A short note.\n    props: { text: string }");
      expect(description).toContain("- box (takes children)");
    });

    it("serves the view page with an import map and the parts it can load", async () => {
      const { url } = await parts();
      const origin = new URL(url!).origin;
      const client = await connect(url!);
      const content = (await client.readResource({ uri: (await uriOf(client, "render_view"))! })).contents[0] as unknown as {
        text: string;
        _meta: { ui: { csp: { resourceDomains: string[] } } };
      };
      expect(content._meta.ui.csp.resourceDomains).toEqual([origin]);
      const table = JSON.parse(/id="app-mcp-parts">(.*?)<\/script>/.exec(content.text)![1]!) as Record<
        string,
        { js: string; css?: string }
      >;
      expect(Object.keys(table)).toEqual(["note", "box"]);
      expect(await (await fetch(table.note!.js)).text()).toBe("export default {};");
      expect((await fetch(table.note!.css!)).headers.get("content-type")).toContain("text/css");

      const { imports } = JSON.parse(/<script type="importmap">(.*?)<\/script>/.exec(content.text)![1]!) as {
        imports: Record<string, string>;
      };
      const react = await fetch(imports.react!);
      expect(react.headers.get("cache-control")).toContain("immutable");
      expect(await react.text()).toContain("useState");
    });

    it("rejects a view that uses anything but the parts, telling the model what to fix", async () => {
      const { url } = await parts();
      const client = await connect(url!);
      const ok = await client.callTool({
        name: "render_view",
        arguments: { parts: [{ component: "box", children: [{ component: "note", props: { text: "hi" } }] }] },
      });
      expect(ok.isError).toBeFalsy();
      expect(ok.structuredContent).toHaveProperty("appMcp.id");

      const bad = await client.callTool({
        name: "render_view",
        arguments: {
          parts: [
            { component: "html", props: { body: "<b>x</b>" } },
            { component: "note", props: {}, children: [{ component: "note", props: { text: "a" } }] },
          ],
        },
      });
      expect(bad.isError).toBe(true);
      const text = (bad.content as { text: string }[])[0]!.text;
      expect(text).toContain('parts[0]: there is no part "html". Parts: note, box.');
      expect(text).toMatch(/parts\[1\] \(note\) props: .*text/);
      expect(text).toContain("parts[1] (note) takes no children.");
    });

    it("has no render_view over stdio-style sessions without an origin", async () => {
      const { catalog } = await parts();
      expect((await catalog.snapshot("prod")).view).toBeUndefined();
    });
  });
});
