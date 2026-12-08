import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectAppMcp } from "@app-mcp/sdk";
import { MANIFEST_FORMAT, type ComponentManifest, type EnvironmentManifest } from "@app-mcp/format";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openStaticRegistry } from "./publish/node.js";

const BASE = "https://assets.example.com/app-mcp/";
const rating = (props: Record<string, unknown>): ComponentManifest =>
  ({ name: "rating", description: "Ask the user to rate something.", props, tools: [] }) as unknown as ComponentManifest;
const optional = { type: "object", properties: { question: { type: "string" } } };
const required = { type: "object", properties: { question: { type: "string" } }, required: ["question"] };

describe("openStaticRegistry", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-mcp-static-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const readManifest = async (workspaceId: string, environment = "prod") =>
    JSON.parse(await readFile(join(dir, "public", "e", workspaceId, `${environment}.json`), "utf8")) as EnvironmentManifest;

  it("needs a base URL the first time, keeps it in app-mcp.json and refuses another one later", async () => {
    await expect(openStaticRegistry(dir)).rejects.toThrow(/pass --base-url/);
    await expect(openStaticRegistry(dir, { baseURL: "ftp://x/" })).rejects.toThrow(/http\(s\) directory URL/);
    const { config } = await openStaticRegistry(dir, { baseURL: BASE.slice(0, -1) });
    expect(config.baseURL).toBe(BASE);
    expect(JSON.parse(await readFile(join(dir, "app-mcp.json"), "utf8"))).toEqual(config);

    expect((await openStaticRegistry(dir)).config).toEqual(config);
    await expect(openStaticRegistry(dir, { baseURL: "https://other.example.com/" })).rejects.toThrow(/is published for/);
  });

  it("publishes a component and writes the environment's manifest under public/e/<id>/<env>.json", async () => {
    const onChange = vi.fn();
    const { config, publisher } = await openStaticRegistry(dir, { baseURL: BASE, onChange });
    const result = await publisher.publish(rating(optional), "<!doctype html><p>rating</p>", "prod");
    expect(result).toMatchObject({ version: "1.1", line: 1, created: true, opened: false, environments: { prod: "1.1" } });
    expect(publisher.manifestURL("prod")).toBe(`${BASE}e/${config.workspaceId}/prod.json`);

    const manifest = await readManifest(config.workspaceId);
    expect(manifest).toMatchObject({ format: MANIFEST_FORMAT, environment: "prod", dataTools: true, lines: {} });
    expect(onChange).toHaveBeenLastCalledWith({ workspaceId: config.workspaceId, environment: "prod", revision: manifest.revision });
    expect(manifest.tools.map((t) => t.name)).toEqual(["render_form", "render_chart", "render_rating"]);
    const tool = manifest.tools.find((t) => t.name === "render_rating")!;
    expect(tool).toMatchObject({
      inputSchema: optional,
      run: { kind: "component" },
      _meta: { ui: { resourceUri: "ui://app-mcp/c/rating/1" } },
    });
    // The line's document loads the line's pointer from the static host, so every revision of the line reaches old messages.
    const doc = manifest.resources.find((r) => r.uri === "ui://app-mcp/c/rating/1")!;
    expect(doc.text).toContain(`src="${BASE}`);

    // The same build again changes nothing.
    const again = await publisher.publish(rating(optional), "<!doctype html><p>rating</p>", "prod");
    expect(again).toMatchObject({ version: "1.1", created: false });
    expect((await readManifest(config.workspaceId)).revision).toBe(manifest.revision);
  });

  it("opens a new line on a breaking change and keeps the old one in the manifest's lines", async () => {
    const { config, publisher } = await openStaticRegistry(dir, { baseURL: BASE });
    await publisher.publish(rating(optional), "<!doctype html><p>rating 1</p>", "prod");
    const before = (await readManifest(config.workspaceId)).revision;
    const result = await publisher.publish(rating(required), "<!doctype html><p>rating 2</p>", "prod");
    expect(result).toMatchObject({ version: "2.1", line: 2, opened: true });

    const manifest = await readManifest(config.workspaceId);
    expect(manifest.revision).toBeGreaterThan(before);
    expect(manifest.tools.find((t) => t.name === "render_rating")!._meta).toMatchObject({ ui: { resourceUri: "ui://app-mcp/c/rating/2" } });
    expect(Object.keys(manifest.lines)).toEqual(["rating/1"]);
    expect(manifest.lines["rating/1"]!.uri).toBe("ui://app-mcp/c/rating/1");
  });

  it("writes a manifest per environment, with suffixed names outside prod, that @app-mcp/sdk reads", async () => {
    const { config, publisher } = await openStaticRegistry(dir, { baseURL: BASE });
    await publisher.createEnvironment("staging");
    await publisher.publish(rating(optional), "<!doctype html><p>rating</p>", "staging");
    const staging = await readManifest(config.workspaceId, "staging");
    expect(staging.tools.map((t) => t.name)).toEqual(["render_form_staging", "render_chart_staging", "render_rating_staging"]);

    const appMcp = connectAppMcp({
      url: publisher.manifestURL("staging"),
      refreshSeconds: 0,
      fetch: async (input) => {
        const key = String(input).slice(BASE.length);
        return new Response(await readFile(join(dir, "public", key)), { headers: { "content-type": "application/json" } });
      },
    });
    await appMcp.ready();
    expect(appMcp.manifest()).toEqual(staging);
    appMcp.close();
  });
});
